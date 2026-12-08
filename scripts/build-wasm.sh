#!/bin/bash
# Rebuild src/wasm/dicompare (dicompare's Rust header reader, compiled to WASM)
# from a dicompare checkout. Needs Rust with the wasm32-unknown-unknown target
# and wasm-pack. Usage: scripts/build-wasm.sh [path/to/dicompare]
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
src="${1:-$here/../dicompare}"
wasm-pack build "$src/crates/wasm" --release --target web --out-dir "$here/src/wasm/dicompare" --out-name dicompare
rm -f "$here/src/wasm/dicompare/.gitignore"
echo "Built from dicompare $(git -C "$src" rev-parse --short HEAD)" > "$here/src/wasm/dicompare/BUILT_FROM"
