#!/usr/bin/env python3
"""Set Neon's checkpoint limit to 900K on supported Linux x64 agy releases."""

import argparse
import hashlib
import os
from pathlib import Path
import platform
import shutil
import stat
import subprocess
import tempfile

# Stock digest -> (verified patched digest, patch offset).
RELEASES = {
    # 1.5.13
    "c3fd2c848abf88a243936f33e25bf5970802a7651840b5199318fcd8eb3fdb65": (
        "e9ab68274ace79139db583a8cf65e0524ccccfa55ffdfab6f15d9e2f351c8972", 0x88BA15C,
    ),
    # 1.5.14, same instructions and model IDs at a different offset.
    "37873b8062391b6202a3d3199ec012abc9e53aab720d26cd65699441497d8c94": (
        "79699fa87fb5fda35ee8137d35732a490c91e4c9c1e779c48271b28d47401ebd", 0x894767C,
    ),
    # 1.5.17, same clamp block relocated again.
    "f3f384bd2c15a74a036ebc3b0a2f48695cc6e56523ba0f9524fb6e4c4adb3baa": (
        "f1bd1224c272d5d853d5e4707ea457590fe816e3eda001aa2cd09e4780374bd7", 0x8BBE0FC,
    ),
}

# ClampCheckpointConfigForModelInfo, after its frame setup. Only the four Neon IDs
# (1532–1535) with the original 512K policy are changed. The stock context reserve,
# output caps, stack frame, and alternate strategy call site stay in place.
CLAMP = """
.intel_syntax noprefix
.text
start:
    test rcx, rcx
    je done
    test rdi, rdi
    je done
    mov r8d, [rcx+12]
    cmp r8d, 512000
    jne derive
    mov edx, [rdi+8]
    and edx, -4
    cmp edx, 1532
    jne derive
    mov r8d, 900000
derive:
    mov edx, [rdi+20]
    test r8d, r8d
    jne clamp
    cmp edx, 40000
    jle clamp
    lea r8d, [rdx-40000]
clamp:
    test edx, edx
    jle store
    cmp esi, edx
    jae minimum
    sub edx, esi
minimum:
    cmp edx, r8d
    cmovb r8d, edx
store:
    cmp [rcx+12], r8d
    je output_limit
    mov [rcx+12], r8d
output_limit:
    cmp dword ptr [rcx+64], 3
    je strategy3
    mov rax, [rcx+80]
    test rax, rax
    je done
    cmp byte ptr [rax], 0
    je done
    mov eax, [rdi+112]
    test eax, eax
    jle done
    cmp eax, [rcx+16]
    jae done
    mov [rcx+16], eax
done:
    jmp finish
.org 0x82, 0x90
strategy3:
.set finish, start+0xe6
"""


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="Path to the stock agy executable")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise SystemExit("This patch supports Linux x64 only.")
    original = digest(binary)
    backup = binary.with_name(binary.name + ".stock")
    release = RELEASES.get(original)
    if release is None:
        stock = RELEASES.get(digest(backup)) if backup.is_file() else None
        if stock is not None and original == stock[0]:
            print(f"Already patched: {binary}")
            return
        raise SystemExit(f"Unsupported agy executable: SHA-256 {original}. Nothing changed.")
    patched, offset = release

    with tempfile.TemporaryDirectory(dir=binary.parent, prefix=".neon-checkpoint-") as tmp:
        tmp = Path(tmp)
        obj, code, staged = (tmp / name for name in ("clamp.o", "clamp.bin", "agy"))
        subprocess.run(["as", "--64", "-o", obj, "-"], input=CLAMP, text=True, check=True)
        subprocess.run(["objcopy", "-O", "binary", "-j", ".text", obj, code], check=True)
        shutil.copyfile(binary, staged)
        with staged.open("r+b") as file:
            file.seek(offset)
            file.write(code.read_bytes())
            file.flush()
            os.fsync(file.fileno())
        if digest(staged) != patched:
            raise SystemExit("Patched binary failed its SHA-256 check. Nothing changed.")
        staged.chmod(stat.S_IMODE(binary.stat().st_mode))
        os.link(binary, backup)
        os.replace(staged, binary)
    print(f"Patched {binary}; stock executable at {backup}")


if __name__ == "__main__":
    main()
