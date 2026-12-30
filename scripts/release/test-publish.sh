#!/usr/bin/env bash
# publish.ts against a draft kept in a folder, through a stand-in for gh, with throwaway keys: the manifest it signs
# must be one the installer's ssh-keygen and omoi's updater both take, and the Mac app's signature one Sparkle takes.
# GitHub's attestation check is the one part the stand-in answers yes to.
#
#   scripts/release/test-publish.sh
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

# A copy of publish.ts beside an installer that carries the throwaway release key.
mkdir -p "$work/repo/scripts/release" "$work/keys" "$work/draft" "$work/bin"
cp "$repo/scripts/release/publish.ts" "$work/repo/scripts/release/"
ssh-keygen -q -t ed25519 -N '' -C omoi-release -f "$work/keys/release-key"
key="$(cut -d' ' -f1,2 "$work/keys/release-key.pub")"
sed "s|^RELEASE_KEY=.*|RELEASE_KEY='$key'|" "$repo/scripts/install.sh" >"$work/repo/scripts/install.sh"
head -c 32 /dev/urandom | base64 >"$work/keys/sparkle-key"
printf '# what must never be public\nsecret-?project\n' >"$work/keys/private-words"

# The repository the tag is in: upstream's history, then the fork's own commits, the tag on the last.
git init -q "$work/git"
cd "$work/git"
git config user.name Omoi && git config user.email omoi@users.noreply.github.com
gitc() { git commit -q --allow-empty -m "$1"; }
# A home folder, written so that this file names none.
somehome="/home"/someone
gitc "upstream: mentions $somehome and secret-project, and is not the fork's"
upstream="$(git rev-parse HEAD)"
echo "a change" >file && git add file && gitc "feat: a change"
git tag v0.1.0
git remote add origin "$work/git"

# The draft: two builds, the Mac app, their checksums.
for name in omoi-linux-x64.tar.gz omoi-darwin-arm64.tar.gz omoi-app-darwin.zip; do head -c 4096 /dev/urandom >"$work/draft/$name"; done
(cd "$work/draft" && if command -v sha256sum >/dev/null; then sha256sum -- *; else shasum -a 256 -- *; fi >SHA256SUMS)

# gh, as far as publish.ts asks it: the draft, its files, a yes for each attestation, and a log of what changes.
cat >"$work/bin/gh" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$work/gh.log"
case "\$1 \$2" in
	"release view") printf '{"isDraft":true,"assets":[%s]}\n' "\$(ls "$work/draft" | sed 's/.*/{"name":"&"}/' | paste -sd, -)" ;;
	"release download") cp "$work/draft"/* "\${@: -1}"/ ;;
	"release upload") for file in "\${@:5}"; do cp "\$file" "$work/uploaded-\$(basename "\$file")"; done ;;
	"attestation verify"|"release edit") ;;
	"release list") ;;
	*) exit 9 ;;
esac
EOF
chmod +x "$work/bin/gh"

publish() { PATH="$work/bin:$PATH" TMPDIR="$work" bun "$work/repo/scripts/release/publish.ts" "$@" --keys "$work/keys" --upstream "$upstream"; }

# A personal detail in the fork's own commits stops it, before anything is signed; --accept lets a seen one stand.
echo "path $somehome/work" >file && git add file && gitc "fix: the secretproject's way"
git tag -f v0.1.0 >/dev/null
publish --check v0.1.0 >"$work/out" 2>&1 && fail "--check let a personal detail through"
grep -q "message: fix: the secretproject's way" "$work/out" && grep -q "added: +path $somehome/work" "$work/out" ||
	fail "--check did not name both lines: $(cat "$work/out")"
publish v0.1.0 >"$work/out" 2>&1 && fail "publish.ts published past a personal detail"
! [ -f "$work/gh.log" ] || ! grep -q "^release upload" "$work/gh.log" || fail "uploaded despite a personal detail"
publish --check v0.1.0 --accept "$(git rev-parse --short HEAD)" >/dev/null || fail "--accept"
git reset -q --hard HEAD~1 && git tag -f v0.1.0 >/dev/null
echo "ok   a private word or a home folder in a commit's message or lines stops it; upstream's commits are not searched"

publish v0.1.0 >"$work/out" 2>&1 || { cat "$work/out"; fail "publish.ts"; }

manifest="$work/uploaded-manifest.txt"
[ -f "$manifest" ] && [ -f "$manifest.sig" ] || [ -f "$work/uploaded-manifest.txt.sig" ] || fail "no manifest uploaded"
grep -qx "version 0.1.0" "$manifest" || fail "manifest version"
grep -q "^file omoi-linux-x64.tar.gz 4096 [0-9a-f]\{64\} https://github.com/AshishKumar4/omoi/releases/download/v0.1.0/omoi-linux-x64.tar.gz$" "$manifest" ||
	fail "manifest file line: $(cat "$manifest")"
printf 'omoi-release %s\n' "$key" >"$work/allowed"
ssh-keygen -Y verify -f "$work/allowed" -I omoi-release -n omoi-release -s "$work/uploaded-manifest.txt.sig" <"$manifest" >/dev/null ||
	fail "the installer's check refuses the manifest"
echo "ok   the manifest names every file with its size, checksum and address, and ssh-keygen -Y verify takes it"

cat >"$work/check.ts" <<EOF
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { parseManifest } from "$repo/packages/coding-agent/src/update/manifest";
import { assertSshSignature } from "$repo/packages/coding-agent/src/update/sshsig";
const manifest = fs.readFileSync("$manifest");
assertSshSignature(manifest, fs.readFileSync("$work/uploaded-manifest.txt.sig", "utf8"), "$key", "omoi-release");
if (parseManifest(manifest.toString()).files.size !== 3) throw new Error("not three files");
const appcast = fs.readFileSync("$work/uploaded-appcast.xml", "utf8");
const signature = /sparkle:edSignature="([^"]+)"/.exec(appcast)?.[1] ?? "";
const seed = Buffer.from(fs.readFileSync("$work/keys/sparkle-key", "utf8").trim(), "base64");
const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
if (!crypto.verify(null, fs.readFileSync("$work/draft/omoi-app-darwin.zip"), crypto.createPublicKey(key), Buffer.from(signature, "base64")))
	throw new Error("the appcast's signature does not match the zip");
if (!appcast.includes("<sparkle:version>0.1.0</sparkle:version>")) throw new Error("appcast version");
EOF
bun "$work/check.ts" || fail "omoi's updater or Sparkle's check refuses"
echo "ok   omoi's updater takes the manifest; the appcast's EdDSA signature is the Mac app zip's"
grep -q "^release edit v0.1.0 --repo AshishKumar4/omoi --draft=false --latest" "$work/gh.log" || fail "not published: $(cat "$work/gh.log")"
[ "$(grep -c '^attestation verify' "$work/gh.log")" = 3 ] || fail "not every file's attestation was checked"
echo "ok   every file's attestation is checked, then the draft is published as the latest release"
echo "publish: all passed"
