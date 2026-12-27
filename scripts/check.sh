#!/bin/sh
# One command: build the guest and the host, run their tests, run the acceptance
# check with the official MCP client, stop everything.
#
#   scripts/check.sh stand   fake station; Linux and macOS
#   scripts/check.sh luna    real Luna. On macOS it is cross-compiled for the
#                            Midi target and runs in a container without network
#
# LUNA_DIR points to the Luna working copy (default: ../luna).
set -eu
mode=${1:-stand}
cd "$(dirname "$0")/.."
here=$PWD
luna=$(cd "${LUNA_DIR:-../luna}" && pwd)
command -v cargo >/dev/null || PATH="$HOME/.cargo/bin:$PATH"
report=dist/report-$mode.json
# Cargo would put the programs into another directory, and old ones would run.
unset CARGO_BUILD_TARGET
mkdir -p dist
rm -f "$report" # an old result must not outlive a failed run

# The contract is copied so that both sides build alone. It must not drift.
diff -r contract "$luna/wasm-host/contract"

stamp=client/node_modules/.checked
if ! cmp -s client/package-lock.json "$stamp"; then
    (cd client && npm ci --ignore-scripts --no-audit --no-fund)
    cp client/package-lock.json "$stamp"
fi
scripts/build-guest.sh
manifest=$luna/Cargo.toml
# The tests prove the limits one by one; the client below proves the whole path.
cargo test --quiet --locked --target-dir target
cargo test --quiet --locked --manifest-path "$manifest" --target-dir "$luna/target" -p luna-wasm-host
examples=$luna/target/release/examples
rm -f "$examples/stand" "$examples/hostile_guests"
cargo build --quiet --locked --release --manifest-path "$manifest" --target-dir "$luna/target" -p luna-wasm-host --examples
"$examples/hostile_guests" dist/hostile

case $mode in
stand)
    node client/check.mjs --host stand --binary "$examples/stand" --report "$report"
    ;;
luna)
    if [ "$(uname -s)" = Linux ]; then
        on=$luna/target/on/release/luna-yandexmidi
        off=$luna/target/off/release/luna-yandexmidi
        rm -f "$on" "$off"
        cargo build --quiet --locked --release --manifest-path "$manifest" -p luna-yandexmidi --target-dir "$luna/target/off"
        cargo build --quiet --locked --release --manifest-path "$manifest" -p luna-yandexmidi --features wasm-plugins --target-dir "$luna/target/on"
        node client/check.mjs --host luna --binary "$on" --off "$off" --report "$report"
    else
        target=aarch64-unknown-linux-musl
        (
            cd "$luna"
            rm -f "target/on/$target/release/luna-yandexmidi" "target/off/$target/release/luna-yandexmidi"
            cargo-zigbuild build --quiet --locked --release --target $target -p luna-yandexmidi --target-dir target/off
            cargo-zigbuild build --quiet --locked --release --target $target -p luna-yandexmidi --features wasm-plugins --target-dir target/on
        )
        docker run --rm --init --network none --memory 1g \
            -v "$luna/target:/luna:ro" -v "$here:/ext" -w /ext node:24-trixie-slim \
            node client/check.mjs --host luna \
            --binary "/luna/on/$target/release/luna-yandexmidi" \
            --off "/luna/off/$target/release/luna-yandexmidi" --report "$report"
    fi
    ;;
*) echo "usage: $0 stand|luna" >&2; exit 2 ;;
esac
