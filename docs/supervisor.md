# Supervisor sessions

A supervisor is an ordinary terminal session that owns other sessions and keeps them on what the user asked, as the user would by hand: it asks for status, has them reground, tells them to go on, and corrects their course with the user's own words. Another supervisor can own it.

## Owning

`/supervise` lists the running sessions. `/supervise 1, 3` or `/supervise dew, Lab-Main` owns those, in place of the ones before; `/supervise off` owns none. The supervisor's journal keeps what it owns by each session's conversation id (a `supervision` entry), so a restart or `/resume` on either side changes nothing. A supervisor tells the room what it owns (`owns` in its mesh state); taking a session another supervisor owns says so and asks.

## What it sees

Of each owned session only its conversation layer: the user's words and the session's main answers, read from its file as it grows. No tool calls, no interim text, so its context fills slowly. When it starts owning, and after its own compaction, it is shown the newest of each session within one budget. The user's words to an owned session come into its context as they are sent, and wake nothing; the answers are collected.

## When it wakes

At once when an owned session asks the user something (its `ask` tool) or has compacted. Else every 30 minutes, if answers have collected or a session stands still with work open: idle, and the last thing in it is the user's words or the supervisor's message without an answer, or a question to the user. It is told of each standstill once.

## What it does

One tool, `supervise`:

- `status`: the owned sessions, what each does, and what waits.
- `read`: one session's conversation in a time, or its newest messages, whole.
- `say`: write into a session as if the user had typed it: `status`, `reground`, `continue`, or `correct` with `quote`, the user's own words exactly.

The owned session's model gets an ordinary user message. Its journal keeps `sentBy`, the supervisor's conversation id: nothing of it counts as the user's words. A session whose socket does not tell `ready.supportsSentBy` is read only for a supervisor.

## What holds it, in code

- A correction quotes the user: the quote must stand word for word (whitespace aside) in their own messages, in an owned session or to the supervisor. The answer shows its date and every later message of theirs to that session: a later one wins over it, which the model weighs.
- One at a time: nothing more goes to a session until it has answered the supervisor's last message.
- The user first: nothing goes into a session within 5 minutes of their last message to it. A message of theirs to it that the supervisor has not read yet refuses `say`, and is in its context then.
