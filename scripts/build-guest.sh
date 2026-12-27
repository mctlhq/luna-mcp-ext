#!/bin/sh
# Builds dist/mcp.wasm and the second module for the replacement test,
# checks their real imports and exports, and writes checksums.
set -eu
cd "$(dirname "$0")/.."
command -v cargo >/dev/null || PATH="$HOME/.cargo/bin:$PATH"
cargo_home=${CARGO_HOME:-$HOME/.cargo}
# Panic messages hold source paths. Remap them: the module must not carry the
# name of the person who built it, and builds must match between machines.
# With the rust-src component rustc writes the real path of the standard library
# instead of its usual virtual one, so give it that one back.
sysroot=$(rustc --print sysroot)
commit=$(rustc -vV | sed -n 's/^commit-hash: //p')
# The encoded form is separated by 0x1f, so a path may contain spaces.
sep=$(printf '\037')
CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$cargo_home=/cargo$sep--remap-path-prefix=$PWD=/src$sep--remap-path-prefix=$sysroot/lib/rustlib/src/rust=/rustc/$commit$sep-Clink-arg=-zstack-size=131072"
export CARGO_ENCODED_RUSTFLAGS
target=wasm32-unknown-unknown
mkdir -p dist
build() { # <output> [cargo flags]
    out=$1; shift
    # An explicit directory: CARGO_TARGET_DIR must not make us copy an old file.
    cargo build --quiet --locked --release --target-dir target --target "$target" -p luna-mcp-guest "$@"
    cp "target/$target/release/mcp.wasm" "dist/$out"
    node scripts/check-module.mjs "dist/$out"
}
build mcp-test-version.wasm --features test-version
build mcp.wasm
cd dist
if command -v sha256sum >/dev/null; then sha256sum mcp.wasm mcp-test-version.wasm; else shasum -a 256 mcp.wasm mcp-test-version.wasm; fi >SHA256SUMS
cat SHA256SUMS
