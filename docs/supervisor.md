# Supervisor sessions

A supervisor is an ordinary terminal session that owns other sessions and keeps them on what the user asked, as the user would by hand: it asks for status, has them reground, tells them to go on, and corrects their course with the user's own words. Another supervisor can own it.

## Owning

`/supervise` lists the running sessions. `/supervise 1, 3` or `/supervise dew, Lab-Main` owns those, in place of the ones before; `/supervise off` owns none. The supervisor's journal keeps what it owns by each session's conversation id (a `supervision` entry), so a restart or `/resume` on either side changes nothing. A supervisor tells the room what it owns (`owns` in its mesh state); taking a session another supervisor owns says so and asks.

## What it sees

Of each owned session only its conversation layer: the user's words and the session's main answers, read from its file as it grows. No tool calls, no interim text, so its context fills slowly. When it starts owning, and after its own compaction, it is shown the newest of each session within one budget. The user's words to an owned session come into its context as they are sent, and wake nothing; the answers are collected.

## The ledger

What goes wrong in a long session is less that it forgets than that nobody holds its claims against the request and its proof. So the supervisor keeps a ledger of each owned session (`supervision-ledger` entries in its journal, the newest per session holding): each request of the user's in their own words, checked word for word; what the session last claimed of it, in its own words, checked against its answers; the proof the supervisor saw itself; the figures the session gave; and what it announced by when. The ledger comes with the view at the start and after the supervisor's own compaction.

A small model (the `smol` role) reads the answers of a session that has a ledger against it: an answer to the user at once, answers to notices together, 20 of them or after 10 minutes, whichever comes first. It flags a claim of done, a figure, an announcement with its time, and a comparison with another baseline; a flag is kept only where the answers hold its words. Code wakes the supervisor for done without a proof it has seen, the same figure twice, another baseline, and an announced thing whose time is over. The flags are hints: the supervisor looks itself before it says anything. A failed model flags nothing; the beat catches the rest.

## When it wakes

At once when an owned session asks the user something (its `ask` tool) or has compacted, and for what the ledger flags. Else every 30 minutes, if answers have collected or a session stands still with work open: idle, and the last thing in it is the user's words or the supervisor's message without an answer, or a question to the user. It is told of each standstill once.

## What it does

One tool, `supervise`:

- `status`: the owned sessions, what each does, and what waits.
- `read`: one session's conversation in a time, or its newest messages, whole.
- `note`: change a session's ledger: an item with the user's request, the session's claim, the proof seen, or drop it.
- `say`: write into a session as if the user had typed it: `status`, `reground`, `continue`, `proof` (ask for the proof of a claim), or `correct` with `quote`, the user's own words exactly.

The owned session's model gets an ordinary user message. Its journal keeps `sentBy`, the supervisor's conversation id: nothing of it counts as the user's words. A session whose socket does not tell `ready.supportsSentBy` is read only for a supervisor.

## What holds it, in code

- A correction quotes the user: the quote must stand word for word (whitespace aside) in their own messages, in an owned session or to the supervisor. The answer shows its date and every later message of theirs to that session: a later one wins over it, which the model weighs.
- One at a time: nothing more goes to a session until it has answered the supervisor's last message; at most 6 messages a day into one session.
- The user first: nothing goes into a session within 5 minutes of their last message to it. A message of theirs to it that the supervisor has not read yet refuses `say`, and is in its context then.

## Replay

`bun scripts/supervisor-replay.ts` replays a session's conversation layer to a supervisor, reading only: `classify` marks the user's messages that only steer (status, proof, reground, go on, a call-out of a wrong claim), which `run` hides; `run` drives the real supervisor on a clock of its own through a time window, keeps what it would say instead of sending it, and writes a log and a summary with its messages, the user's words in the hours after each, and its replies, refusals and tokens per day. Its only tool is `supervise`: its other tools would read today's files, not those of then.
