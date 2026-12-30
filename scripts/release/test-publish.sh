#!/usr/bin/env bash
# publish.ts against a draft kept in a folder, through a stand-in for gh, with a throwaway key: the manifest it signs
# must name every file of the draft, the Mac app's too, and be one the installer's ssh-keygen and omoi's updater
# both take. GitHub's attestation check is the one part the stand-in answers yes to.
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
printf 'a change, tested as someone@example.test\n' >file && git add file && gitc "feat: a change"
git tag v0.1.0
git remote add origin "$work/git"

# The draft: two builds and the Mac app, packed as the release packs them, each holding $1 beside bytes of chance; and
# their checksums.
draft() {
	mkdir -p "$work/payload"
	{ head -c 4096 /dev/urandom; printf '%s' "$1"; } >"$work/payload/omoi"
	tar -C "$work/payload" -czf "$work/draft/omoi-linux-x64.tar.gz" omoi
	tar -C "$work/payload" -czf "$work/draft/omoi-darwin-arm64.tar.gz" omoi
	rm -f "$work/draft/omoi-app-darwin.zip"
	(cd "$work/payload" && zip -q "$work/draft/omoi-app-darwin.zip" omoi)
	(cd "$work/draft" && rm -f SHA256SUMS && if command -v sha256sum >/dev/null; then sha256sum -- *; else shasum -a 256 -- *; fi >SHA256SUMS.new && mv SHA256SUMS.new SHA256SUMS)
}
draft "the text of a build"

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

# A build whose text names a private word stops it too, before anything is signed.
draft "a path to /srv/secret-project/notes in a build"
publish v0.1.0 >"$work/out" 2>&1 && fail "publish.ts published a build that names a private word"
grep -q "holds 1 piece(s) of text that name what is private" "$work/out" && grep -q "secret-project/notes" "$work/out" ||
	fail "publish.ts did not say which build named a private word: $(cat "$work/out")"
! [ -f "$work/gh.log" ] || ! grep -q "^release upload" "$work/gh.log" || fail "uploaded a build that names a private word"
draft "the text of a build"
echo "ok   a build whose text, unpacked from its tar or zip, names a private word stops it"

# What gh is asked from here on is this publishing's alone.
rm -f "$work/gh.log"
publish v0.1.0 >"$work/out" 2>&1 || { cat "$work/out"; fail "publish.ts"; }

manifest="$work/uploaded-manifest.txt"
[ -f "$manifest" ] && [ -f "$manifest.sig" ] || fail "no manifest uploaded"
grep -qx "version 0.1.0" "$manifest" || fail "manifest version"
grep -q "^file omoi-linux-x64.tar.gz [0-9]* [0-9a-f]\{64\} https://github.com/AshishKumar4/omoi/releases/download/v0.1.0/omoi-linux-x64.tar.gz$" "$manifest" ||
	fail "manifest file line: $(cat "$manifest")"
printf 'omoi-release %s\n' "$key" >"$work/allowed"
ssh-keygen -Y verify -f "$work/allowed" -I omoi-release -n omoi-release -s "$manifest.sig" <"$manifest" >/dev/null ||
	fail "the installer's check refuses the manifest"
echo "ok   the manifest names every file with its size, checksum and address, and ssh-keygen -Y verify takes it"

cat >"$work/check.ts" <<EOF
import * as fs from "node:fs";
import { parseManifest } from "$repo/packages/coding-agent/src/update/manifest";
import { assertSshSignature } from "$repo/packages/coding-agent/src/update/sshsig";
const manifest = fs.readFileSync("$manifest");
assertSshSignature(manifest, fs.readFileSync("$manifest.sig", "utf8"), "$key", "omoi-release");
const app = parseManifest(manifest.toString()).files.get("omoi-app-darwin.zip");
if (app?.sha256 !== new Bun.CryptoHasher("sha256").update(fs.readFileSync("$work/draft/omoi-app-darwin.zip")).digest("hex"))
	throw new Error("the manifest does not name the Mac app's checksum");
EOF
bun "$work/check.ts" || fail "omoi's updater refuses the manifest"
[ "$(ls "$work" | grep -c '^uploaded-')" = 2 ] || fail "uploaded more than the manifest and its signature: $(ls "$work")"
echo "ok   omoi's updater takes the manifest, the Mac app's checksum in it; nothing else is uploaded"
grep -q "^release edit v0.1.0 --repo AshishKumar4/omoi --draft=false --latest" "$work/gh.log" || fail "not published: $(cat "$work/gh.log")"
[ "$(grep -c '^attestation verify' "$work/gh.log")" = 3 ] || fail "not every file's attestation was checked"
echo "ok   every file's attestation is checked, then the draft is published as the latest release"
echo "publish: all passed"
