#!/usr/bin/env bash
# Build the PokeBurn program (.so) + IDL.
#
# Two toolchain workarounds, both unavoidable with Solana 1.18 (BPF rustc 1.75):
#  1. The BPF cargo only reads Cargo.lock v3, but host cargo keeps bumping it to
#     v4 — so pin it back before every build.
#  2. anchor 0.30.1's IDL builder calls proc_macro2::Span::source_file(), removed
#     from modern rustc and unbuildable on every toolchain here. So skip anchor's
#     IDL step (--no-idl) and generate the IDL deterministically instead.
set -e
cd "$(dirname "$0")"

if sed --version >/dev/null 2>&1; then
  sed -i 's/^version = 4$/version = 3/' Cargo.lock   # GNU
else
  sed -i '' 's/^version = 4$/version = 3/' Cargo.lock # BSD/macOS
fi

anchor build --no-idl "$@"
node scripts/gen-idl.js
