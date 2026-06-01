# PokeBurn on-chain — deploy · verify · integrate

The Anchor program that makes burns real, publishes the drop odds on-chain, and
lets the authority withdraw accrued SOL behind a safety flag.

- **Program id:** `HSuZqAbWgtJipGDV7h45ZqUPhh42hgQQYg3fiMuSUZLV`
  (from `target/deploy/pokeburn-keypair.json` — **keep that keypair safe**).
- **Source:** [`programs/pokeburn/src/lib.rs`](programs/pokeburn/src/lib.rs)

## What it does (locked design)

| Requirement | How |
|---|---|
| Odds visible to everyone | `Config.odds` + `Config.tiers` are stored on-chain. They're the **exact curve parameters** the site uses, so anyone can read the account and recompute the probability for any burn size. |
| Token + program + site integration | `burn()` does a real SPL `burn` (gone forever), records the provably-fair `server_seed_hash` commit, accrues a SOL fee, and emits `BurnEvent`. The backend verifies that event before revealing the card. |
| Withdraw all funds | Only **SOL** accrues (full token burn ⇒ no token vault). Withdrawals are **locked** until the authority sets `updated = true`; then `withdraw(lamports)` / `withdraw_all()` pay out to the authority. The flag is public on `Config`. |
| Token verification after deploy | §4 below — verifiable program build, on-chain IDL, and token-metadata/registry verification. |
| Authority | Single deployer key at launch; `set_authority` hands it to a Squads multisig later. |

---

## 1. Prerequisites

```bash
solana --version   # 1.18.17
anchor --version   # 0.30.1
```

A funded deployer keypair at `~/.config/solana/id.json` — **this key becomes the
program authority** (it can change odds and withdraw).

## 2. Build

```bash
cd onchain
./build.sh           # builds the .so and (re)generates the IDL + TS types
```

`build.sh` works around two unavoidable Solana-1.18 toolchain quirks: it pins
`Cargo.lock` to v3 (the BPF rustc 1.75 can't read v4), and it skips anchor's
built-in IDL step — which calls `proc_macro2::Span::source_file()`, removed from
modern rustc — generating the IDL deterministically via `scripts/gen-idl.js`
instead (discriminators are just `sha256("global:<ix>")[..8]`). Outputs:
`target/deploy/pokeburn.so`, `target/idl/pokeburn.json`, `target/types/pokeburn.ts`.

Tests (all green): `COPYFILE_DISABLE=1 anchor test --skip-build` — the
`COPYFILE_DISABLE=1` avoids a macOS `solana-test-validator` genesis-unpack bug.

## 3. Deploy

```bash
# devnet first
solana config set --url devnet && solana airdrop 2
anchor deploy --provider.cluster devnet

# mainnet
solana config set --url mainnet-beta
anchor deploy --provider.cluster mainnet
```

## 4. Right after deploy — verification (do this immediately)

### 4a. Verifiable program build (explorers show verified source)
```bash
cargo install solana-verify
solana-verify build                              # reproducible docker build
solana-verify verify-from-repo -u <rpc> \
  --program-id HSuZqAbWgtJipGDV7h45ZqUPhh42hgQQYg3fiMuSUZLV <git-url>
```

### 4b. Publish the IDL on-chain (explorers decode your txs/accounts)
```bash
anchor idl init  HSuZqAbWgtJipGDV7h45ZqUPhh42hgQQYg3fiMuSUZLV \
  -f target/idl/pokeburn.json --provider.cluster mainnet
# later: anchor idl upgrade <PID> -f target/idl/pokeburn.json
```

### 4c. Token verification
- Attach **Metaplex token metadata** (name, symbol, logo URI) to the `$PokeBurn` mint.
- Submit to the explorers / **Jupiter token list** / verified-token registries so the
  mint shows verified with a logo.
- Point the program at the mint: call `set_token_mint` (or pass it at `initialize`).

## 5. Initialize (token NOT required)

`initialize` no longer needs the mint — pass `Pubkey::default()` now and plug the
token in later with `set_token_mint`. Burns stay blocked until a real mint is set.

```bash
# now, without a token (RPC = Helius, WALLET = your funded deployer):
RPC="https://mainnet.helius-rpc.com/?api-key=<KEY>" WALLET=~/.config/solana/deployer.json \
  FEE_LAMPORTS=0 npx ts-node scripts/initialize.ts

# later, when the token launches (just the mint address — from its Solscan link):
MINT=<pokeburn-mint> RPC="https://mainnet.helius-rpc.com/?api-key=<KEY>" \
  WALLET=~/.config/solana/deployer.json npx ts-node scripts/set-token-mint.ts
```

The odds it writes mirror the backend curve so **on-chain odds == site odds**:

| param | value | meaning |
|---|---|---|
| `min_burn` | `200000` | floor burn |
| `d0_bps` | `3200` | decay at the floor (0.32) |
| `p_bps` | `2200` | how fast it heats up (0.22) |
| `d_min_bps` / `d_max_bps` | `3000` / `6000` | decay clamp |
| `tiers` | `common, uncommon, rare, rareHolo, legendary, secret, ultraRare, trophy` | 8 tier keys |
| `burn_fee_lamports` | e.g. `0` or `1000000` (0.001 SOL) | SOL accrued per burn |

```bash
npx ts-node scripts/initialize.ts   # uses these exact values (client/pokeburn.ts)
```

## 6. Wire the site + backend

Env:
```
# apps/api/.env
POKEBURN_MINT=<mint>
ONCHAIN_SETTLEMENT=true
POKEBURN_PROGRAM=HSuZqAbWgtJipGDV7h45ZqUPhh42hgQQYg3fiMuSUZLV

# apps/web/.env.local
NEXT_PUBLIC_POKEBURN_MINT=<mint>
NEXT_PUBLIC_ONCHAIN_SETTLEMENT=true
NEXT_PUBLIC_POKEBURN_PROGRAM=HSuZqAbWgtJipGDV7h45ZqUPhh42hgQQYg3fiMuSUZLV
```

- **Frontend:** the burn button calls `program.burn()` (`client/pokeburn.ts → buildBurnIx`)
  instead of a raw SPL burn, so the commit hash is recorded and `BurnEvent` is emitted.
- **Backend `settle`:** parse `BurnEvent` from the tx (`parseBurnEvents`) and check the
  `amount` + `server_seed_hash` match the commit before revealing.
- Until the mint is configured **and readable on-chain**, the site automatically shows
  the maintenance card (`apps/web/src/hooks/useTokenStatus.ts`) — no burns possible.

## 7. Withdraw the accrued SOL (the `updated` flag)

Withdrawals are **locked** by default:
```
set_updated(true)        # unlock — visible to everyone on Config
withdraw(lamports)       # partial
withdraw_all()           # everything spendable (vault stays rent-exempt)
set_updated(false)       # re-lock
```

## 8. Hand control to a multisig (recommended)

```
set_authority(<squads-pubkey>)                                   # program authority
solana program set-upgrade-authority <PID> \
  --new-upgrade-authority <squads-pubkey>                        # upgrade authority
```
