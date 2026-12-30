#!/usr/bin/env bash
# The core for Linux, as the Swift package OmoiCore in <folder>: the core's static library in <folder>/lib, its C header
# as a system library, and the Swift UniFFI makes to call it. For the apps' Swift tests off a Mac; Swift finds the
# library when told where it is: `swift test -Xlinker -L<folder>/lib`.
set -euo pipefail

out=${1:?usage: linux.sh <folder>}
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
cargo build --locked --release -p omoi-core-ffi --lib
library=${CARGO_TARGET_DIR:-target}/release/libomoi_core_ffi.a

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The Swift is read from the library itself, so it is the Swift of exactly this build.
cargo run --locked --release -p omoi-core-ffi --features bindgen --bin uniffi-bindgen -- \
	generate --library "$library" --language swift --out-dir "$work"

rm -rf "$out"
mkdir -p "$out"
cp -R crates/core-ffi/swift/. "$out/"
cp "$work/omoi_core_ffi.swift" "$out/Sources/OmoiCore/"
mkdir -p "$out/Sources/omoi_core_ffiFFI" "$out/lib"
cp "$work/omoi_core_ffiFFI.h" "$out/Sources/omoi_core_ffiFFI/"
# UniFFI's module map uses Darwin; this one names the library to link instead.
cat >"$out/Sources/omoi_core_ffiFFI/module.modulemap" <<'MAP'
module omoi_core_ffiFFI {
	header "omoi_core_ffiFFI.h"
	link "omoi_core_ffi"
	export *
}
MAP
cp "$library" "$out/lib/"
