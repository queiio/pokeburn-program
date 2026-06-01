/**
 * Initialize the PokeBurn program with the on-chain odds (mirrors the backend
 * curve) once the $PokeBurn mint exists.
 *
 *   MINT=<mint> RPC=https://api.devnet.solana.com FEE_LAMPORTS=0 \
 *     npx ts-node scripts/initialize.ts
 */
import { AnchorProvider, BN, Wallet } from '@coral-xyz/anchor';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { buildInitializeIx, configPda, getProgram, vaultPda } from '../client/pokeburn';

async function main() {
  const RPC = process.env.RPC ?? 'https://api.mainnet-beta.solana.com';
  const MINT = process.env.MINT; // optional — omit if the token isn't live yet
  const FEE = new BN(process.env.FEE_LAMPORTS ?? '0');

  const kpPath = process.env.WALLET ?? `${homedir()}/.config/solana/id.json`;
  const authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(kpPath, 'utf8'))));
  const provider = new AnchorProvider(new Connection(RPC, 'confirmed'), new Wallet(authority), { commitment: 'confirmed' });
  const program = getProgram(provider);

  const mint = MINT ? new PublicKey(MINT) : PublicKey.default;
  const ix = await buildInitializeIx(program, authority.publicKey, mint, FEE);
  const sig = await provider.sendAndConfirm(new Transaction().add(ix), [authority]);

  console.log('✓ initialized:', sig);
  console.log('  authority:', authority.publicKey.toBase58());
  console.log('  mint     :', MINT ?? '(not set — run set_token_mint after token launch)');
  console.log('  config   :', configPda().toBase58());
  console.log('  vault    :', vaultPda().toBase58());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
