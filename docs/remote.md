# Remote access

`omp remote` lets a paired phone follow and control the sessions of this PC. It needs a private network that forwards one port to this PC, such as Tailscale; it never listens on the network itself.

## Set up

```
omp config set remote.host <address>   # where the phone reaches this PC, such as its Tailscale address
omp remote install                     # run the service now and at every start (Linux, systemd)
omp remote pair                        # show a QR code for the app
```

| Command | Effect |
| --- | --- |
| `omp remote` | List paired phones |
| `omp remote pair` | Pair one phone. The code works once, for 2 minutes |
| `omp remote remove <id>` | Remove a phone and close its connections |
| `omp remote uninstall` | Stop the service. Paired phones are kept |
| `omp remote serve` | Run the service in the foreground |

Interactive sessions appear by themselves. A session of an older omp shows in the list but cannot be opened.

From the phone you can also:

- Start a session in a folder, or resume a saved one. It runs in `tmux`, so it needs no window and keeps running when the service stops. Open it on the PC with `tmux -L omp-remote attach`.
- End a session. It saves first, as when its terminal closes.
- Read usage and statistics, and hold or release an account.
- Change settings. Credentials are never sent: the phone sees only whether one is set, and they can be changed only on the PC.

## Security

- The service listens on `127.0.0.1:47821` only. A private network must forward to it. Allow the phone that port and no other: a userspace Tailscale client forwards every port to this PC's loopback, where other programs listen.
- The PC is a self-signed certificate in `~/.omp/remote`. The QR code carries its fingerprint, and the phone accepts no other.
- A phone is a P-256 key made in its Secure Enclave. The PC stores the public half in `~/.omp/remote/devices.json`. Every connection signs a new nonce together with the PC's fingerprint, so a signature works once and for one PC.
- Pairing needs the QR code and a confirmation at the PC that both screens show the same six digits.
- A connection gets nothing before it proves its device. It has one attempt and 10 seconds.

A paired phone can do what a terminal on this PC can do. With the default approval mode, a prompt from the phone runs tools without asking.

## What goes over the network

A phone has one connection for the session list and every session it opens. Each session is sent with [`follow`](./rpc.md#following-a-session): compact entries once, then only what changes. An idle session sends nothing. Usage and statistics arrive as short summaries, not as the full reports of `omp usage` and `omp stats`. The connection is compressed as one stream.

## Sessions on this PC

Each interactive session serves the [RPC protocol](./rpc.md) on `~/.omp/run/sessions/<pid>.sock`, which only the same user can open. The service carries a phone's connection to that socket. Prompts, session changes and dialogs go through the terminal's own code, so the terminal stays usable, and the first answer to a question closes it everywhere.

`/goal`, `/plan`, `/loop`, `/new` and `/clear` work as prompts there. Other commands that need the screen are refused by name. The RPC commands `goal`, `login`, `navigate_tree`, `btw`, live voice, dictation and host tools are not available on that socket.
