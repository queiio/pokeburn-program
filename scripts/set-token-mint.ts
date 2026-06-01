/**
 * Plug the real $PokeBurn mint into the program once the token launches.
 * Until this runs, burns are blocked (mint is Pubkey::default).
 *
 *   MINT=<mint> WALLET=<deployer.json> RPC=<helius-url> npx ts-node scripts/set-token-mint.ts
 */
import { AnchorProvider, Wallet } from '@coral-xyz/anchor';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { configPda, getProgram } from '../client/pokeburn';

async function main() {
  const RPC = process.env.RPC ?? 'https://api.mainnet-beta.solana.com';
  const MINT = process.env.MINT;
  if (!MINT) throw new Error('set MINT=<pokeburn mint address>');

  const kpPath = process.env.WALLET ?? `${homedir()}/.config/solana/id.json`;
  const authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(kpPath, 'utf8'))));
  const provider = new AnchorProvider(new Connection(RPC, 'confirmed'), new Wallet(authority), { commitment: 'confirmed' });
  const program = getProgram(provider);

  const sig = await program.methods
    .setTokenMint()
    .accounts({ tokenMint: new PublicKey(MINT), authority: authority.publicKey })
    .rpc();

  const cfg = await program.account.config.fetch(configPda());
  console.log('✓ token mint set:', cfg.tokenMint.toBase58());
  console.log('  tx:', sig);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
