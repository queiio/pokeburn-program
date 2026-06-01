/**
 * Print the live on-chain Config (odds, flags, mint, authority).
 *   RPC=<helius> WALLET=<any.json> npx ts-node scripts/show-config.ts
 */
import { AnchorProvider, Wallet } from '@coral-xyz/anchor';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { configPda, decodeKey, getProgram, vaultPda } from '../client/pokeburn';

async function main() {
  const RPC = process.env.RPC ?? 'https://api.mainnet-beta.solana.com';
  const kpPath = process.env.WALLET ?? `${homedir()}/.config/solana/id.json`;
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(kpPath, 'utf8'))));
  const provider = new AnchorProvider(new Connection(RPC, 'confirmed'), new Wallet(kp), {});
  const program = getProgram(provider);
  const cfg: any = await program.account.config.fetch(configPda());

  const notSet = cfg.tokenMint.equals(PublicKey.default);
  console.log('config     :', configPda().toBase58());
  console.log('vault      :', vaultPda().toBase58());
  console.log('authority  :', cfg.authority.toBase58());
  console.log('token_mint :', cfg.tokenMint.toBase58(), notSet ? '(not set yet — burns blocked)' : '');
  console.log('updated    :', cfg.updated, '→', cfg.updated ? 'withdrawals UNLOCKED' : 'withdrawals locked');
  console.log('paused     :', cfg.paused);
  console.log('burn_fee   :', cfg.burnFeeLamports.toString(), 'lamports');
  console.log('total_burned/pulls:', cfg.totalBurned.toString(), '/', cfg.totalPulls.toString());
  console.log('odds       :', `min_burn=${cfg.odds.minBurn} d0=${cfg.odds.d0Bps} p=${cfg.odds.pBps} dmin=${cfg.odds.dMinBps} dmax=${cfg.odds.dMaxBps} (bps)`);
  console.log('tiers      :', cfg.tiers.map((t: any) => decodeKey(t.key)).join(', '));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
