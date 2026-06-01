import * as anchor from '@coral-xyz/anchor';
import { BN, Program } from '@coral-xyz/anchor';
import {
  createAssociatedTokenAccount,
  createMint,
  getAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { assert } from 'chai';
import { configPda, oddsParams, tierDefs, vaultPda } from '../client/pokeburn';
import type { Pokeburn } from '../target/types/pokeburn';

describe('pokeburn', () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Pokeburn as Program<Pokeburn>;
  const authority = (provider.wallet as anchor.Wallet).payer;

  const DECIMALS = 6;
  const FEE = new BN(0.002 * LAMPORTS_PER_SOL);
  const scale = (whole: number) => new BN(whole).mul(new BN(10).pow(new BN(DECIMALS)));
  let mint: PublicKey;
  let burnerAta: PublicKey;

  before(async () => {
    mint = await createMint(provider.connection, authority, authority.publicKey, null, DECIMALS);
    burnerAta = await createAssociatedTokenAccount(provider.connection, authority, mint, authority.publicKey);
    await mintTo(provider.connection, authority, mint, burnerAta, authority, BigInt(scale(2_000_000).toString()));
  });

  it('initializes WITHOUT a token (mint plugged in later)', async () => {
    await program.methods
      .initialize({ tokenMint: PublicKey.default, burnFeeLamports: FEE, odds: oddsParams(), tiers: tierDefs() })
      .accounts({ authority: authority.publicKey })
      .rpc();

    const cfg = await program.account.config.fetch(configPda());
    assert.equal(cfg.authority.toBase58(), authority.publicKey.toBase58());
    assert.equal(cfg.tokenMint.toBase58(), PublicKey.default.toBase58(), 'mint not set yet');
    assert.equal(cfg.tiers.length, 8);
    assert.equal(cfg.odds.d0Bps, 3200);
    assert.equal(cfg.odds.minBurn.toString(), '200000');
    assert.isFalse(cfg.updated, 'withdrawals start locked');
    assert.isFalse(cfg.paused);
  });

  it('blocks burn before the mint is set', async () => {
    let threw = false;
    try {
      await program.methods
        .burn({ amount: scale(200_000), serverSeedHash: Array(32).fill(1), clientSeed: Array(8).fill(1), nonce: new BN(0) })
        .accounts({ tokenMint: mint, burnerToken: burnerAta, burner: authority.publicKey, tokenProgram: TOKEN_PROGRAM_ID })
        .rpc();
    } catch (e: any) {
      threw = true;
      // blocked either by the MintNotSet guard or the token_mint address constraint
      assert.match(e.toString(), /MintNotSet|WrongMint|token_mint|ConstraintAddress/i);
    }
    assert.isTrue(threw, 'burn must be blocked until the mint is set');
  });

  it('set_token_mint wires the real token', async () => {
    await program.methods.setTokenMint().accounts({ tokenMint: mint, authority: authority.publicKey }).rpc();
    const cfg = await program.account.config.fetch(configPda());
    assert.equal(cfg.tokenMint.toBase58(), mint.toBase58());
  });

  it('burn() destroys tokens, accrues the SOL fee, counts up', async () => {
    const before = await getAccount(provider.connection, burnerAta);
    const vaultBefore = await provider.connection.getBalance(vaultPda());
    const amount = scale(500_000);

    await program.methods
      .burn({ amount, serverSeedHash: Array(32).fill(7), clientSeed: Array(8).fill(3), nonce: new BN(1) })
      .accounts({ tokenMint: mint, burnerToken: burnerAta, burner: authority.publicKey, tokenProgram: TOKEN_PROGRAM_ID })
      .rpc();

    const after = await getAccount(provider.connection, burnerAta);
    assert.equal((before.amount - after.amount).toString(), amount.toString(), 'tokens burned');

    const vaultAfter = await provider.connection.getBalance(vaultPda());
    assert.equal(vaultAfter - vaultBefore, FEE.toNumber(), 'fee accrued to vault');

    const cfg = await program.account.config.fetch(configPda());
    assert.equal(cfg.totalPulls.toString(), '1');
    assert.equal(cfg.totalBurned.toString(), amount.toString());
  });

  it('blocks withdraw while `updated` is false', async () => {
    let threw = false;
    try {
      await program.methods.withdrawAll().accounts({ authority: authority.publicKey }).rpc();
    } catch (e: any) {
      threw = true;
      assert.include(e.toString(), 'WithdrawLocked');
    }
    assert.isTrue(threw, 'withdraw must be locked');
  });

  it('rejects a non-authority withdraw', async () => {
    const stranger = anchor.web3.Keypair.generate();
    await provider.connection.confirmTransaction(
      await provider.connection.requestAirdrop(stranger.publicKey, LAMPORTS_PER_SOL),
    );
    let threw = false;
    try {
      await program.methods.setUpdated(true).accounts({ authority: stranger.publicKey }).signers([stranger]).rpc();
    } catch {
      threw = true;
    }
    assert.isTrue(threw, 'only authority can flip the flag');
  });

  it('withdraws everything once `updated` is true', async () => {
    await program.methods.setUpdated(true).accounts({ authority: authority.publicKey }).rpc();

    const vaultBefore = await provider.connection.getBalance(vaultPda());
    assert.isAtLeast(vaultBefore, FEE.toNumber());

    await program.methods.withdrawAll().accounts({ authority: authority.publicKey }).rpc();

    const rentMin = await provider.connection.getMinimumBalanceForRentExemption(8 + 1);
    const vaultAfter = await provider.connection.getBalance(vaultPda());
    assert.isAtMost(vaultAfter, rentMin, 'vault drained to rent-exempt minimum');
  });
});
