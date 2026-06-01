//! PokeBurn — burn-to-claim, on-chain.
//!
//! Design (locked with the product owner):
//!   * Tier odds live on-chain in `Config` → anyone can read & verify the exact
//!     drop curve. Transparency is a first-class property, not a promise.
//!   * Burning is a REAL SPL burn (tokens gone forever). The program records the
//!     commit hash for the provably-fair reveal and emits an event the backend
//!     reads back before revealing the card.
//!   * The only withdrawable balance is SOL the program accrues (per-burn fee).
//!     Withdrawals are LOCKED until the authority flips the `updated` flag — then
//!     it can pull everything out. `set_authority` hands control to a multisig.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{program::invoke, system_instruction};
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount};

declare_id!("HSuZqAbWgtJipGDV7h45ZqUPhh42hgQQYg3fiMuSUZLV");

const MAX_TIERS: usize = 12;

#[program]
pub mod pokeburn {
    use super::*;

    /// One-time setup. Call once the $PokeBurn mint exists. `odds` + `tiers` are
    /// published on-chain; `burn_fee_lamports` is the SOL accrued per burn.
    pub fn initialize(ctx: Context<Initialize>, args: InitArgs) -> Result<()> {
        require!(args.tiers.len() >= 2 && args.tiers.len() <= MAX_TIERS, PokeErr::BadTiers);
        args.odds.validate()?;

        let cfg = &mut ctx.accounts.config;
        cfg.authority = ctx.accounts.authority.key();
        cfg.token_mint = args.token_mint; // may be Pubkey::default() until the token launches
        cfg.vault = ctx.accounts.vault.key();
        cfg.bump = ctx.bumps.config;
        cfg.vault_bump = ctx.bumps.vault;
        cfg.paused = false;
        cfg.updated = false;
        cfg.burn_fee_lamports = args.burn_fee_lamports;
        cfg.total_burned = 0;
        cfg.total_pulls = 0;
        cfg.odds = args.odds;
        cfg.tiers = args.tiers;

        ctx.accounts.vault.bump = ctx.bumps.vault;
        Ok(())
    }

    /// Update the published odds. Visible to everyone the instant it lands.
    pub fn set_odds(ctx: Context<AdminOnly>, odds: OddsParams, tiers: Vec<TierDef>) -> Result<()> {
        require!(tiers.len() >= 2 && tiers.len() <= MAX_TIERS, PokeErr::BadTiers);
        odds.validate()?;
        let cfg = &mut ctx.accounts.config;
        cfg.odds = odds;
        cfg.tiers = tiers;
        Ok(())
    }

    /// Pause / resume burning (mirrors the site's maintenance switch on-chain).
    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.config.paused = paused;
        Ok(())
    }

    /// The withdraw master-switch. While false, NO funds can leave the program.
    pub fn set_updated(ctx: Context<AdminOnly>, updated: bool) -> Result<()> {
        ctx.accounts.config.updated = updated;
        emit!(UpdatedFlagSet { updated });
        Ok(())
    }

    /// Adjust the per-burn SOL fee that accrues to the vault.
    pub fn set_fee(ctx: Context<AdminOnly>, burn_fee_lamports: u64) -> Result<()> {
        ctx.accounts.config.burn_fee_lamports = burn_fee_lamports;
        Ok(())
    }

    /// Point the program at the $PokeBurn mint (e.g. once the token launches).
    pub fn set_token_mint(ctx: Context<SetMint>) -> Result<()> {
        ctx.accounts.config.token_mint = ctx.accounts.token_mint.key();
        Ok(())
    }

    /// Hand authority to a new key — typically a Squads multisig post-launch.
    pub fn set_authority(ctx: Context<AdminOnly>, new_authority: Pubkey) -> Result<()> {
        let cfg = &mut ctx.accounts.config;
        emit!(AuthorityChanged { previous: cfg.authority, new: new_authority });
        cfg.authority = new_authority;
        Ok(())
    }

    /// Burn $PokeBurn for a pull. Destroys the tokens via SPL `burn`, accrues the
    /// SOL fee, records the commit hash, and emits the event the backend verifies
    /// before revealing the (provably-fair, off-chain-rolled) card.
    pub fn burn(ctx: Context<BurnCtx>, args: BurnArgs) -> Result<()> {
        require!(ctx.accounts.config.token_mint != Pubkey::default(), PokeErr::MintNotSet);
        require!(!ctx.accounts.config.paused, PokeErr::Paused);
        require!(args.amount > 0, PokeErr::ZeroAmount);

        // 1) destroy the tokens — gone forever
        token::burn(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Burn {
                    mint: ctx.accounts.token_mint.to_account_info(),
                    from: ctx.accounts.burner_token.to_account_info(),
                    authority: ctx.accounts.burner.to_account_info(),
                },
            ),
            args.amount,
        )?;

        // 2) accrue the SOL fee into the vault (withdrawable by authority)
        let fee = ctx.accounts.config.burn_fee_lamports;
        if fee > 0 {
            invoke(
                &system_instruction::transfer(&ctx.accounts.burner.key(), &ctx.accounts.vault.key(), fee),
                &[
                    ctx.accounts.burner.to_account_info(),
                    ctx.accounts.vault.to_account_info(),
                    ctx.accounts.system_program.to_account_info(),
                ],
            )?;
        }

        // 3) book-keeping + the reveal commit
        let cfg = &mut ctx.accounts.config;
        cfg.total_burned = cfg.total_burned.checked_add(args.amount as u128).ok_or(PokeErr::Overflow)?;
        cfg.total_pulls = cfg.total_pulls.checked_add(1).ok_or(PokeErr::Overflow)?;

        emit!(BurnEvent {
            burner: ctx.accounts.burner.key(),
            amount: args.amount,
            server_seed_hash: args.server_seed_hash,
            client_seed: args.client_seed,
            nonce: args.nonce,
            fee_lamports: fee,
            total_burned: cfg.total_burned,
            total_pulls: cfg.total_pulls,
        });
        Ok(())
    }

    /// Withdraw `lamports` of accrued SOL to the authority. Requires the
    /// `updated` flag to be on. Leaves the vault rent-exempt so it stays usable.
    pub fn withdraw(ctx: Context<Withdraw>, lamports: u64) -> Result<()> {
        require!(ctx.accounts.config.updated, PokeErr::WithdrawLocked);
        let spendable = ctx.accounts.spendable()?;
        require!(lamports <= spendable, PokeErr::InsufficientFunds);
        ctx.accounts.pay_out(lamports)?;
        emit!(WithdrawEvent { to: ctx.accounts.authority.key(), lamports, drained_all: false });
        Ok(())
    }

    /// Drain every withdrawable lamport to the authority in one shot. Requires the
    /// `updated` flag. The tiny rent deposit stays so the vault survives.
    pub fn withdraw_all(ctx: Context<Withdraw>) -> Result<()> {
        require!(ctx.accounts.config.updated, PokeErr::WithdrawLocked);
        let spendable = ctx.accounts.spendable()?;
        require!(spendable > 0, PokeErr::InsufficientFunds);
        ctx.accounts.pay_out(spendable)?;
        emit!(WithdrawEvent { to: ctx.accounts.authority.key(), lamports: spendable, drained_all: true });
        Ok(())
    }
}

// ─────────────────────────── state ───────────────────────────

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub authority: Pubkey,
    pub token_mint: Pubkey,
    pub vault: Pubkey,
    pub bump: u8,
    pub vault_bump: u8,
    pub paused: bool,
    /// Withdraw master-switch. While false, no funds can leave the program.
    pub updated: bool,
    pub burn_fee_lamports: u64,
    pub total_burned: u128,
    pub total_pulls: u64,
    pub odds: OddsParams,
    #[max_len(MAX_TIERS)]
    pub tiers: Vec<TierDef>,
}

/// SOL vault — a program-owned PDA. Burn fees land here; the authority withdraws.
#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub bump: u8,
}

/// Parameters of the published drop curve. For tier r (0 = most common):
///   decay  = clamp(d0 * (amount/min_burn)^p, d_min, d_max)   (all bps = value*10000)
///   weight = decay^r ,  probability = weight / Σ weights
/// Storing the params (not a static table) keeps the *exact* amount-scaled odds
/// verifiable on-chain for any burn size.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct OddsParams {
    pub min_burn: u64,
    pub d0_bps: u16,
    pub p_bps: u16,
    pub d_min_bps: u16,
    pub d_max_bps: u16,
}

impl OddsParams {
    fn validate(&self) -> Result<()> {
        require!(self.min_burn > 0, PokeErr::BadOdds);
        require!(self.d0_bps > 0 && self.d0_bps < 10_000, PokeErr::BadOdds);
        require!(self.d_min_bps > 0 && self.d_min_bps <= self.d_max_bps && self.d_max_bps < 10_000, PokeErr::BadOdds);
        Ok(())
    }
}

/// A tier label (e.g. "common", "trophy"), null-padded to 12 bytes.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct TierDef {
    pub key: [u8; 12],
}

// ─────────────────────────── args ───────────────────────────

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitArgs {
    /// The $PokeBurn mint. Pass `Pubkey::default()` (all-zero) if the token isn't
    /// launched yet — set it later with `set_token_mint`. Burns are blocked until set.
    pub token_mint: Pubkey,
    pub burn_fee_lamports: u64,
    pub odds: OddsParams,
    pub tiers: Vec<TierDef>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct BurnArgs {
    /// Raw token amount (already scaled by mint decimals).
    pub amount: u64,
    /// sha256(serverSeed) committed by the backend before this burn.
    pub server_seed_hash: [u8; 32],
    pub client_seed: [u8; 8],
    pub nonce: u64,
}

// ─────────────────────────── contexts ───────────────────────────

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(init, payer = authority, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(init, payer = authority, space = 8 + Vault::INIT_SPACE, seeds = [b"vault"], bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = authority @ PokeErr::Unauthorized)]
    pub config: Account<'info, Config>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct SetMint<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = authority @ PokeErr::Unauthorized)]
    pub config: Account<'info, Config>,
    pub token_mint: Account<'info, Mint>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct BurnCtx<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"vault"], bump = config.vault_bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, address = config.token_mint @ PokeErr::WrongMint)]
    pub token_mint: Account<'info, Mint>,
    #[account(
        mut,
        constraint = burner_token.mint == config.token_mint @ PokeErr::WrongMint,
        constraint = burner_token.owner == burner.key() @ PokeErr::Unauthorized,
    )]
    pub burner_token: Account<'info, TokenAccount>,
    #[account(mut)]
    pub burner: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = authority @ PokeErr::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"vault"], bump = config.vault_bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub authority: Signer<'info>,
}

impl<'info> Withdraw<'info> {
    /// Lamports above the vault's rent-exempt minimum.
    fn spendable(&self) -> Result<u64> {
        let vault_ai = self.vault.to_account_info();
        let rent_min = Rent::get()?.minimum_balance(vault_ai.data_len());
        Ok(vault_ai.lamports().saturating_sub(rent_min))
    }

    fn pay_out(&self, lamports: u64) -> Result<()> {
        let vault_ai = self.vault.to_account_info();
        let dest_ai = self.authority.to_account_info();
        **vault_ai.try_borrow_mut_lamports()? -= lamports;
        **dest_ai.try_borrow_mut_lamports()? += lamports;
        Ok(())
    }
}

// ─────────────────────────── events ───────────────────────────

#[event]
pub struct BurnEvent {
    pub burner: Pubkey,
    pub amount: u64,
    pub server_seed_hash: [u8; 32],
    pub client_seed: [u8; 8],
    pub nonce: u64,
    pub fee_lamports: u64,
    pub total_burned: u128,
    pub total_pulls: u64,
}

#[event]
pub struct WithdrawEvent {
    pub to: Pubkey,
    pub lamports: u64,
    pub drained_all: bool,
}

#[event]
pub struct UpdatedFlagSet {
    pub updated: bool,
}

#[event]
pub struct AuthorityChanged {
    pub previous: Pubkey,
    pub new: Pubkey,
}

// ─────────────────────────── errors ───────────────────────────

#[error_code]
pub enum PokeErr {
    #[msg("not the program authority")]
    Unauthorized,
    #[msg("burns are paused")]
    Paused,
    #[msg("amount must be greater than zero")]
    ZeroAmount,
    #[msg("token account / mint does not match the configured $PokeBurn mint")]
    WrongMint,
    #[msg("token mint is not set yet — call set_token_mint")]
    MintNotSet,
    #[msg("withdrawals are locked — set the `updated` flag first")]
    WithdrawLocked,
    #[msg("insufficient withdrawable balance")]
    InsufficientFunds,
    #[msg("tier table must have 2..=12 entries")]
    BadTiers,
    #[msg("odds parameters are invalid")]
    BadOdds,
    #[msg("arithmetic overflow")]
    Overflow,
}
