#!/usr/bin/env bash
# Pack the Linux app the way the installer and the updater take it: a gzip tar holding app/, which becomes
# <release>/app beside omoi. The entry's Exec line names `omoi-desktop`; the installer writes the full path in.
#
#   scripts/release/package-linux-app.sh <built omoi-desktop> <out.tar.gz>
set -euo pipefail

binary="$1" out="$2"
data="$(cd "$(dirname "$0")/../../apps/linux/data" && pwd)"
id=dev.omp_remote.Omoi
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/app/icons/hicolor/scalable/apps" "$stage/app/icons/hicolor/symbolic/apps"
install -m 755 "$binary" "$stage/app/omoi-desktop"
install -m 644 "$data/$id.desktop" "$stage/app/$id.desktop"
install -m 644 "$data/icons/hicolor/scalable/apps/$id.svg" "$stage/app/icons/hicolor/scalable/apps/"
install -m 644 "$data/icons/hicolor/symbolic/apps/$id-symbolic.svg" "$stage/app/icons/hicolor/symbolic/apps/"
grep -qx "Exec=omoi-desktop" "$stage/app/$id.desktop" || { echo "$id.desktop has no Exec=omoi-desktop line" >&2; exit 1; }
mkdir -p "$(dirname "$out")"
tar -C "$stage" -czf "$out" app
ls -l "$out"
