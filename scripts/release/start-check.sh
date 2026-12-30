#!/usr/bin/env bash
# Start a packed omoi the way a new machine would: unpacked into a folder of its own, with an empty home and
# none of the runner's environment. It must name its version and pass its own smoke test.
#
#   scripts/release/start-check.sh <omoi-<target>.tar.gz> <version>
set -euo pipefail

archive="$1" version="$2"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/home"
tar -xzf "$archive" -C "$work/bin"
[ "$(ls "$work/bin")" = omoi ] || { echo "::error::$archive holds $(ls "$work/bin" | tr '\n' ' '), not omoi alone"; exit 1; }

fresh() { env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME="$work/home" TERM=dumb "$work/bin/omoi" "$@"; }

line="$(fresh --version)"
echo "$line"
case "$line" in "omoi $version (omp/"*")") ;; *) echo "::error::--version says '$line', not omoi $version"; exit 1 ;; esac
fresh --help >/dev/null
fresh --smoke-test
