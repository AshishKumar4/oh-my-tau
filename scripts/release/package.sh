#!/usr/bin/env bash
# Pack one omoi build the way the installer and the updater take it: a gzip tar that holds the program as `omoi`.
#
#   scripts/release/package.sh <built binary> <out.tar.gz>
set -euo pipefail

binary="$1" out="$2"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp "$binary" "$stage/omoi"
chmod 755 "$stage/omoi"
mkdir -p "$(dirname "$out")"
# A Mac's tar would add AppleDouble files for extended attributes; the signature is inside the program itself.
COPYFILE_DISABLE=1 tar -C "$stage" -czf "$out" omoi
ls -l "$out"
