# Omoi does not ship a Windows installer.
#
# Upstream's `install.ps1` installs upstream oh-my-pi: prebuilt binaries from its
# build service (build.stencil.so), the @oh-my-pi/pi-coding-agent npm package, or
# a can1357/oh-my-pi source checkout. Any of them would replace an Omoi
# build, so this copy installs nothing and says how Omoi installs instead.
# It runs no download, package manager or git command.

[Console]::Error.WriteLine(@"
This is Omoi, a fork of oh-my-pi. It installs from source with a bash
script. On Windows, run it inside WSL:

    curl -fsSL https://raw.githubusercontent.com/AshishKumar4/omoi/main/scripts/install.sh | bash

Run the same command again to update.
"@)
exit 1
