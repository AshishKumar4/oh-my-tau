#!/usr/bin/env bash
# The Linux app of a release, on a system with GTK 4.22 and libadwaita 1.9 and their headers: its core's tests,
# the program, packed as the installer takes it, and started once. Run it as a user who is not root: the core's
# tests check what happens when a folder refuses to be written, which root's writes never are.
#
#   scripts/release/build-linux-app.sh <x64|arm64>
set -euo pipefail

arch="$1"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
[ "$(id -u)" != 0 ] || { echo "run this as a user who is not root" >&2; exit 1; }
if ! command -v rustup >/dev/null && ! [ -x "$HOME/.cargo/bin/rustup" ]; then
	curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain none
fi
export PATH="$HOME/.cargo/bin:$PATH"
cd "$repo"
# The toolchain rust-toolchain.toml names: the workspace's cargo configuration asks for its nightly.
rustup toolchain install --profile minimal
# The core is a crate of the root workspace, its tests run from there; the app is a workspace of its own.
cargo test --locked -p omoi-core
cd apps/linux
cargo build --locked --release -p omoi-desktop
cd "$repo"
bash scripts/release/package-linux-app.sh apps/linux/target/release/omoi-desktop "dist/omoi-app-linux-$arch.tar.gz"
bash scripts/release/start-linux-app.sh "dist/omoi-app-linux-$arch.tar.gz"
