/**
 * PokeBurn on-chain client — shared by the web app (build a burn tx) and the
 * backend (verify a burn by reading its event). Framework-agnostic: pass in an
 * AnchorProvider.
 */
import { AnchorProvider, BN, EventParser, Program } from '@coral-xyz/anchor';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import idl from '../target/idl/pokeburn.json';
import type { Pokeburn } from '../target/types/pokeburn';

export const POKEBURN_PROGRAM_ID = new PublicKey('HSuZqAbWgtJipGDV7h45ZqUPhh42hgQQYg3fiMuSUZLV');
export const CONFIG_SEED = Buffer.from('config');
export const VAULT_SEED = Buffer.from('vault');

export const configPda = (programId = POKEBURN_PROGRAM_ID): PublicKey =>
  PublicKey.findProgramAddressSync([CONFIG_SEED], programId)[0];
export const vaultPda = (programId = POKEBURN_PROGRAM_ID): PublicKey =>
  PublicKey.findProgramAddressSync([VAULT_SEED], programId)[0];

export const getProgram = (provider: AnchorProvider): Program<Pokeburn> =>
  new Program(idl as Pokeburn, provider);

// ───────── odds — must match apps/api/src/fairness/rarity.engine.ts ─────────
export const POKEBURN_ODDS = { minBurn: 200_000, d0Bps: 3200, pBps: 2200, dMinBps: 3000, dMaxBps: 6000 };
export const TIER_KEYS = [
  'common', 'uncommon', 'rare', 'rareHolo', 'legendary', 'secret', 'ultraRare', 'trophy',
] as const;

export const oddsParams = () => ({
  minBurn: new BN(POKEBURN_ODDS.minBurn),
  d0Bps: POKEBURN_ODDS.d0Bps,
  pBps: POKEBURN_ODDS.pBps,
  dMinBps: POKEBURN_ODDS.dMinBps,
  dMaxBps: POKEBURN_ODDS.dMaxBps,
});

const encodeKey = (s: string): number[] => {
  const b = new Uint8Array(12);
  b.set(new TextEncoder().encode(s).slice(0, 12));
  return Array.from(b);
};
export const decodeKey = (arr: number[] | Uint8Array): string =>
  new TextDecoder().decode(Uint8Array.from(arr)).replace(/\0+$/, '');

export const tierDefs = (keys: readonly string[] = TIER_KEYS) => keys.map((k) => ({ key: encodeKey(k) }));

/** Probability per tier at a burn size — the exact curve the on-chain params encode. */
export function probabilities(amount: number, nTiers = TIER_KEYS.length): number[] {
  const { minBurn, d0Bps, pBps, dMinBps, dMaxBps } = POKEBURN_ODDS;
  const ratio = Math.max(1, amount / minBurn);
  const d = Math.min(dMaxBps / 1e4, Math.max(dMinBps / 1e4, (d0Bps / 1e4) * Math.pow(ratio, pBps / 1e4)));
  const w = Array.from({ length: nTiers }, (_, r) => Math.pow(d, r));
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / sum);
}

// ───────── instruction builders ─────────
// Pass PublicKey.default (all-zero) for tokenMint if the token isn't live yet,
// then call set_token_mint later. Burns stay blocked until a real mint is set.
export const buildInitializeIx = (
  program: Program<Pokeburn>,
  authority: PublicKey,
  tokenMint: PublicKey = PublicKey.default,
  burnFeeLamports: BN = new BN(0),
): Promise<TransactionInstruction> =>
  program.methods
    .initialize({ tokenMint, burnFeeLamports, odds: oddsParams(), tiers: tierDefs() })
    .accounts({ authority })
    .instruction();

export interface BurnInput {
  amount: BN; // raw (already scaled by mint decimals)
  serverSeedHash: number[]; // 32 bytes
  clientSeed: number[]; // 8 bytes
  nonce: BN;
}

export const buildBurnIx = (
  program: Program<Pokeburn>,
  burner: PublicKey,
  tokenMint: PublicKey,
  args: BurnInput,
): Promise<TransactionInstruction> =>
  program.methods
    .burn(args)
    .accounts({
      tokenMint,
      burnerToken: getAssociatedTokenAddressSync(tokenMint, burner, true),
      burner,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();

export interface ParsedBurn {
  burner: string;
  amount: string;
  serverSeedHash: number[];
  clientSeed: number[];
  nonce: string;
}

/** Backend: pull the BurnEvent(s) out of a confirmed tx's logs to verify a burn. */
export function parseBurnEvents(program: Program<Pokeburn>, logs: string[]): ParsedBurn[] {
  const parser = new EventParser(program.programId, program.coder);
  const out: ParsedBurn[] = [];
  for (const ev of parser.parseLogs(logs)) {
    if (ev.name.toLowerCase() === 'burnevent') {
      const d = ev.data as any;
      out.push({
        burner: d.burner.toBase58(),
        amount: d.amount.toString(),
        serverSeedHash: d.serverSeedHash,
        clientSeed: d.clientSeed,
        nonce: d.nonce.toString(),
      });
    }
  }
  return out;
}
