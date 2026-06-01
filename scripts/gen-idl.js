/**
 * Deterministic IDL generator for the PokeBurn program.
 *
 * Anchor 0.30.1's built-in IDL builder calls proc_macro2::Span::source_file(),
 * an API removed from modern rustc — so `anchor build`'s IDL step can't run on
 * this toolchain. The IDL is pure data, though: discriminators are just
 * sha256("global:<ix>")[..8] etc., and the layouts come straight from lib.rs.
 * This emits the exact same IDL + a TS types shim, no compiler required.
 *
 *   node scripts/gen-idl.js
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ADDRESS = 'HSuZqAbWgtJipGDV7h45ZqUPhh42hgQQYg3fiMuSUZLV';
const SYSTEM = '11111111111111111111111111111111';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

const disc = (prefix, name) =>
  Array.from(crypto.createHash('sha256').update(`${prefix}:${name}`).digest().subarray(0, 8));
const bytes = (s) => Array.from(Buffer.from(s, 'utf8'));

const CONFIG_PDA = { kind: 'const', value: bytes('config') };
const VAULT_PDA = { kind: 'const', value: bytes('vault') };
const configAcc = (writable) => ({ name: 'config', writable, pda: { seeds: [CONFIG_PDA] } });
const vaultAcc = (writable) => ({ name: 'vault', writable, pda: { seeds: [VAULT_PDA] } });
const sys = { name: 'system_program', address: SYSTEM };
const tokenProg = { name: 'token_program', address: TOKEN };

const ix = (name, accounts, args) => ({ name, discriminator: disc('global', name), accounts, args });

const instructions = [
  ix('initialize', [configAcc(true), vaultAcc(true), { name: 'authority', writable: true, signer: true }, sys],
    [{ name: 'args', type: { defined: { name: 'InitArgs' } } }]),
  ix('set_odds', [configAcc(true), { name: 'authority', signer: true }],
    [{ name: 'odds', type: { defined: { name: 'OddsParams' } } }, { name: 'tiers', type: { vec: { defined: { name: 'TierDef' } } } }]),
  ix('set_paused', [configAcc(true), { name: 'authority', signer: true }], [{ name: 'paused', type: 'bool' }]),
  ix('set_updated', [configAcc(true), { name: 'authority', signer: true }], [{ name: 'updated', type: 'bool' }]),
  ix('set_fee', [configAcc(true), { name: 'authority', signer: true }], [{ name: 'burn_fee_lamports', type: 'u64' }]),
  ix('set_token_mint', [configAcc(true), { name: 'token_mint' }, { name: 'authority', signer: true }], []),
  ix('set_authority', [configAcc(true), { name: 'authority', signer: true }], [{ name: 'new_authority', type: 'pubkey' }]),
  ix('burn', [configAcc(true), vaultAcc(true), { name: 'token_mint', writable: true }, { name: 'burner_token', writable: true }, { name: 'burner', writable: true, signer: true }, tokenProg, sys],
    [{ name: 'args', type: { defined: { name: 'BurnArgs' } } }]),
  ix('withdraw', [configAcc(false), vaultAcc(true), { name: 'authority', writable: true, signer: true }], [{ name: 'lamports', type: 'u64' }]),
  ix('withdraw_all', [configAcc(false), vaultAcc(true), { name: 'authority', writable: true, signer: true }], []),
];

const struct = (fields) => ({ kind: 'struct', fields });
const types = [
  { name: 'Config', type: struct([
    { name: 'authority', type: 'pubkey' },
    { name: 'token_mint', type: 'pubkey' },
    { name: 'vault', type: 'pubkey' },
    { name: 'bump', type: 'u8' },
    { name: 'vault_bump', type: 'u8' },
    { name: 'paused', type: 'bool' },
    { name: 'updated', type: 'bool' },
    { name: 'burn_fee_lamports', type: 'u64' },
    { name: 'total_burned', type: 'u128' },
    { name: 'total_pulls', type: 'u64' },
    { name: 'odds', type: { defined: { name: 'OddsParams' } } },
    { name: 'tiers', type: { vec: { defined: { name: 'TierDef' } } } },
  ]) },
  { name: 'Vault', type: struct([{ name: 'bump', type: 'u8' }]) },
  { name: 'OddsParams', type: struct([
    { name: 'min_burn', type: 'u64' },
    { name: 'd0_bps', type: 'u16' },
    { name: 'p_bps', type: 'u16' },
    { name: 'd_min_bps', type: 'u16' },
    { name: 'd_max_bps', type: 'u16' },
  ]) },
  { name: 'TierDef', type: struct([{ name: 'key', type: { array: ['u8', 12] } }]) },
  { name: 'InitArgs', type: struct([
    { name: 'token_mint', type: 'pubkey' },
    { name: 'burn_fee_lamports', type: 'u64' },
    { name: 'odds', type: { defined: { name: 'OddsParams' } } },
    { name: 'tiers', type: { vec: { defined: { name: 'TierDef' } } } },
  ]) },
  { name: 'BurnArgs', type: struct([
    { name: 'amount', type: 'u64' },
    { name: 'server_seed_hash', type: { array: ['u8', 32] } },
    { name: 'client_seed', type: { array: ['u8', 8] } },
    { name: 'nonce', type: 'u64' },
  ]) },
  { name: 'BurnEvent', type: struct([
    { name: 'burner', type: 'pubkey' },
    { name: 'amount', type: 'u64' },
    { name: 'server_seed_hash', type: { array: ['u8', 32] } },
    { name: 'client_seed', type: { array: ['u8', 8] } },
    { name: 'nonce', type: 'u64' },
    { name: 'fee_lamports', type: 'u64' },
    { name: 'total_burned', type: 'u128' },
    { name: 'total_pulls', type: 'u64' },
  ]) },
  { name: 'WithdrawEvent', type: struct([
    { name: 'to', type: 'pubkey' },
    { name: 'lamports', type: 'u64' },
    { name: 'drained_all', type: 'bool' },
  ]) },
  { name: 'UpdatedFlagSet', type: struct([{ name: 'updated', type: 'bool' }]) },
  { name: 'AuthorityChanged', type: struct([{ name: 'previous', type: 'pubkey' }, { name: 'new', type: 'pubkey' }]) },
];

const accounts = ['Config', 'Vault'].map((name) => ({ name, discriminator: disc('account', name) }));
const events = ['BurnEvent', 'WithdrawEvent', 'UpdatedFlagSet', 'AuthorityChanged'].map((name) => ({ name, discriminator: disc('event', name) }));

const errorList = [
  'Unauthorized:not the program authority',
  'Paused:burns are paused',
  'ZeroAmount:amount must be greater than zero',
  'WrongMint:token account / mint does not match the configured $PokeBurn mint',
  'MintNotSet:token mint is not set yet — call set_token_mint',
  'WithdrawLocked:withdrawals are locked — set the `updated` flag first',
  'InsufficientFunds:insufficient withdrawable balance',
  'BadTiers:tier table must have 2..=12 entries',
  'BadOdds:odds parameters are invalid',
  'Overflow:arithmetic overflow',
];
const errors = errorList.map((e, i) => {
  const [name, ...m] = e.split(':');
  return { code: 6000 + i, name, msg: m.join(':') };
});

const idl = {
  address: ADDRESS,
  metadata: { name: 'pokeburn', version: '0.1.0', spec: '0.1.0', description: 'PokeBurn — burn-to-claim with on-chain odds' },
  instructions,
  accounts,
  events,
  errors,
  types,
};

const idlDir = path.join(__dirname, '..', 'target', 'idl');
const typesDir = path.join(__dirname, '..', 'target', 'types');
fs.mkdirSync(idlDir, { recursive: true });
fs.mkdirSync(typesDir, { recursive: true });
fs.writeFileSync(path.join(idlDir, 'pokeburn.json'), JSON.stringify(idl, null, 2));
fs.writeFileSync(
  path.join(typesDir, 'pokeburn.ts'),
  `// Generated by scripts/gen-idl.js — keep in sync with programs/pokeburn/src/lib.rs\nimport idl from '../idl/pokeburn.json';\nexport type Pokeburn = any;\nexport const IDL = idl as Pokeburn;\n`,
);
console.log('wrote target/idl/pokeburn.json and target/types/pokeburn.ts');
console.log('instructions:', instructions.map((i) => i.name).join(', '));
