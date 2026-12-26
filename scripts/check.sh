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
mkdir -p dist
rm -f "$report" # an old result must not outlive a failed run

# The contract is copied so that both sides build alone. It must not drift.
diff -r contract "$luna/wasm-host/contract"

[ -d client/node_modules ] || (cd client && npm ci --ignore-scripts --no-audit --no-fund)
scripts/build-guest.sh
manifest=$luna/Cargo.toml
# The tests prove the limits one by one; the client below proves the whole path.
cargo test --quiet --locked --target-dir target
cargo test --quiet --locked --manifest-path "$manifest" --target-dir "$luna/target" -p luna-wasm-host
cargo build --quiet --locked --release --manifest-path "$manifest" --target-dir "$luna/target" -p luna-wasm-host --examples
"$luna/target/release/examples/hostile_guests" dist/hostile

case $mode in
stand)
    node client/check.mjs --host stand --binary "$luna/target/release/examples/stand" --report "$report"
    ;;
luna)
    if [ "$(uname -s)" = Linux ]; then
        cargo build --quiet --locked --release --manifest-path "$manifest" -p luna-yandexmidi --target-dir "$luna/target/off"
        cargo build --quiet --locked --release --manifest-path "$manifest" -p luna-yandexmidi --features wasm-plugins --target-dir "$luna/target/on"
        on=$luna/target/on/release/luna-yandexmidi
        off=$luna/target/off/release/luna-yandexmidi
        node client/check.mjs --host luna --binary "$on" --off "$off" --report "$report"
    else
        target=aarch64-unknown-linux-musl
        (
            cd "$luna"
            cargo-zigbuild build --quiet --locked --release --target $target -p luna-yandexmidi --target-dir target/off &
            other=$!
            # Do not leave the second build behind after a failure or Ctrl-C.
            trap 'kill "$other" 2>/dev/null || true' EXIT
            trap 'exit 130' INT TERM HUP
            cargo-zigbuild build --quiet --locked --release --target $target -p luna-yandexmidi --features wasm-plugins --target-dir target/on
            wait "$other"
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
