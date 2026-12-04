#!/bin/sh
# Builds src/audioWorklets/idtap_klatt.wasm, IDTAP's Klatt voice, from HAI-Res/idtap-klatt at the commit in
# src/audioWorklets/KLATT_COMMIT. The .wasm is committed so the app builds (and Vercel deploys) without Rust;
# run this after changing KLATT_COMMIT and commit both. Needs git access to the (private) crate and a Rust
# toolchain with the wasm32-unknown-unknown target (rustup target add wasm32-unknown-unknown).
#   IDTAP_KLATT_DIR=/path/to/idtap-klatt  build from a local checkout instead (it must be at that commit).
set -eu
cd "$(dirname "$0")/.."
COMMIT=$(tr -d '[:space:]' < src/audioWorklets/KLATT_COMMIT)
if [ -n "${IDTAP_KLATT_DIR:-}" ]; then
  SRC=$IDTAP_KLATT_DIR
  [ "$(git -C "$SRC" rev-parse HEAD)" = "$COMMIT" ] || { echo "$SRC is not at $COMMIT" >&2; exit 1; }
else
  SRC=$(mktemp -d)/idtap-klatt
  git clone -q https://github.com/HAI-Res/idtap-klatt "$SRC"
  git -C "$SRC" checkout -q "$COMMIT"
fi
(cd "$SRC" && cargo build --release --target wasm32-unknown-unknown)
cp "$SRC/target/wasm32-unknown-unknown/release/idtap_klatt.wasm" src/audioWorklets/idtap_klatt.wasm
shasum -a 256 src/audioWorklets/idtap_klatt.wasm
