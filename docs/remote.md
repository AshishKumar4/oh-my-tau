# Remote access

`omp remote` lets a paired phone follow and control the sessions of this PC. It needs a private network that forwards one port to this PC, such as Tailscale; it never listens on the network itself.

## Set up

```
omp config set remote.host <address>   # where the phone reaches this PC, such as its Tailscale address
omp remote install                     # run the service now and at every start (Linux, systemd)
omp remote pair                        # show a QR code and a link for the app
```

| Command                  | Effect                                             |
| ------------------------ | -------------------------------------------------- |
| `omp remote`             | List paired phones                                 |
| `omp remote pair`        | Pair one phone or Mac. The code works once, for 2 minutes |
| `omp remote remove <id>` | Remove a phone and close its connections           |
| `omp remote uninstall`   | Stop the service. Paired phones are kept           |
| `omp remote serve`       | Run the service in the foreground                  |
| `omp remote stdio`       | Serve one client on stdin and stdout, such as a desktop app over `ssh -T <host> omp remote stdio` |

Interactive sessions appear by themselves. A session of an older omp can be read, but not written to, until you restart it.

From the phone you can also:

- Start a session in a folder, or resume a saved one. It runs in `tmux`, in a session of its own on your default tmux server, so it needs no window and keeps running when the service stops. On the PC, open it in [Home](home.md) with `omoi`. Sessions started by older versions stay on the server `omp-remote`, and Home lists them while it runs.
- End a session. It saves first, as when its terminal closes.
- Read usage and statistics.
- Set an account aside, until a time you choose or until you release it, let sessions use one account of a provider only, and clear the rate limits omp waits out.
- See what is left of the Google accounts of `agy`, add one, and sign in or out. `agy` asks Google for the limits at most every 5 minutes, and only while the app asks for them. To sign in, open the page on the phone and paste the code Google shows; omp does not see the sign-in itself.
- When the app crashed or hung, iOS writes a report. The app hands it to this PC, as `~/.omp/logs/phone-report-<id>.json`, and to nobody else.
- Change settings. Credentials are never sent: the phone sees only whether one is set, and they can be changed only on the PC.

Clients speak the [remote protocol](remote-protocol.md).

## Security

- The service listens on `127.0.0.1:47821` only. A private network must forward to it. Allow the phone that port and no other: a userspace Tailscale client forwards every port to this PC's loopback, where other programs listen.
- The PC is a self-signed certificate in `~/.omp/remote`. The QR code carries its fingerprint, and the phone accepts no other.
- A phone is a P-256 key made in its Secure Enclave. The PC stores the public half in `~/.omp/remote/devices.json`. Every connection signs a new nonce together with the PC's fingerprint, so a signature works once and for one PC.
- Pairing needs the QR code and a confirmation at the PC that both screens show the same six digits.
- A connection gets nothing before it proves its device. It has one attempt and 10 seconds.

A paired phone can do what a terminal on this PC can do. With the default approval mode, a prompt from the phone runs tools without asking.

## What goes over the network

A phone has one connection for the session list and every session it opens. Each session is sent as [`follow`](./rpc.md#following-a-session) frames: compact entries once, then only what changes. An idle session sends nothing. The service follows each session on one connection of its own, whoever opens it: a session opens at once, also while it is busy, and its frames reach every phone in the order the session sent them. The paired connection is compressed (permessage-deflate, as the phone offers it), and `ssh -C` compresses the one through SSH.

The service reads each conversation from its transcript, from the end backward, so a session of any size opens in the same time and looks the same whichever omp started it. A page is about 15 KB. A tool result follows its call, and a message with many steps comes in parts (`<entry id>#<n>`), so a long run is in order and can be read page by page. When the user opens a step, `get_entry` returns all of it.

Of what it reads, the service keeps an index: each line's id, the line it follows and where it is, nothing it shows. So any entry a phone kept, also from before the service restarted, is one lookup, and a branch that goes on from an entry far back is one jump. The index grows backward only as far as a question needs. The largest file seen, 1.6 GB and 572 000 lines, is indexed whole in under a second and takes about 22 MB, which is freed when the session is closed. The page shows the branch the session is on: the one it selected when it has a socket, and otherwise the one its file selects, as the session would load it. An entry that is in no file the session or its agents write is answered with `No entry <id> in this conversation`. Usage and statistics arrive as short summaries, not as the full reports of `omp usage` and `omp stats`. The connection is compressed as one stream.

## Sessions on this PC

Each interactive session serves the [RPC protocol](./rpc.md) on `~/.omp/run/sessions/<pid>.sock`, which only the same user can open. The service carries a phone's commands, and what the session does right now, over that socket. Prompts, session changes and dialogs go through the terminal's own code, so the terminal stays usable, and the first answer to a question closes it everywhere.

`/goal`, `/plan`, `/loop`, `/new` and `/clear` work as prompts there. Other commands that need the screen are refused by name. The RPC commands `goal`, `login`, `navigate_tree`, `btw`, live voice, dictation and host tools are not available on that socket.
