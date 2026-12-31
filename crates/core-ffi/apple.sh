#!/usr/bin/env bash
# The core for Apple's platforms, as the Swift package OmoiCore in <folder>: the static library for the iPhone, its
# simulator and the Mac in one XCFramework, and the Swift UniFFI makes to call it. On a Mac with Xcode and rustup.
set -euo pipefail

out=${1:?usage: apple.sh <folder>}
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
targets=(aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios aarch64-apple-darwin x86_64-apple-darwin)
rustup target add "${targets[@]}"
# All in one build: each compiles its last crates on one core, so one after another took as long as all of them.
cargo build --locked --release -p omoi-core-ffi --lib "${targets[@]/#/--target=}"
library() { echo "${CARGO_TARGET_DIR:-target}/$1/release/libomoi_core_ffi.a"; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/simulator" "$work/mac" "$work/headers"
lipo -create "$(library aarch64-apple-ios-sim)" "$(library x86_64-apple-ios)" -output "$work/simulator/libomoi_core_ffi.a"
lipo -create "$(library aarch64-apple-darwin)" "$(library x86_64-apple-darwin)" -output "$work/mac/libomoi_core_ffi.a"
# The Swift is read from the library itself, so it is the Swift of exactly this build; what reads it needs no optimizing.
cargo run --locked -p omoi-core-ffi --features bindgen --bin uniffi-bindgen -- \
	generate --library "$(library aarch64-apple-darwin)" --language swift --out-dir "$work/swift"
cp "$work/swift/omoi_core_ffiFFI.h" "$work/headers/"
cp "$work/swift/omoi_core_ffiFFI.modulemap" "$work/headers/module.modulemap"

rm -rf "$out"
mkdir -p "$out"
cp -R crates/core-ffi/swift/. "$out/"
mkdir -p "$out/Sources/OmoiCore"
cp "$work/swift/omoi_core_ffi.swift" "$out/Sources/OmoiCore/"
xcodebuild -create-xcframework \
	-library "$(library aarch64-apple-ios)" -headers "$work/headers" \
	-library "$work/simulator/libomoi_core_ffi.a" -headers "$work/headers" \
	-library "$work/mac/libomoi_core_ffi.a" -headers "$work/headers" \
	-output "$out/omoi_core_ffiFFI.xcframework"
for library in "$(library aarch64-apple-ios)" "$work/simulator/libomoi_core_ffi.a" "$work/mac/libomoi_core_ffi.a"; do
	echo "$(du -k "$library" | cut -f1) KB  ${library#"$work/"}"
done
