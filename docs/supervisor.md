# Supervisor sessions

A supervisor is an ordinary terminal session that owns other sessions and keeps them on what the user asked, as the user would by hand: it asks for status, has them reread the user's words, tells them to go on, and corrects their course with the user's own words. Another supervisor can own it, but never one it supervises itself.

## Who supervises whom

The supervised session knows; nobody else decides. `/supervise` in the supervisor lists the running sessions; `/supervise 1, 3` or `/supervise api, web` asks each of those, through its own socket (`supervise_assign`), to take this conversation as its supervisor, in place of the ones before; `/supervise off` lets go of all (`supervise_release`). The session writes a `supervised-by` entry naming its own conversation id, the supervisor's, and since when, and gives the supervisor a token. That record holds:

- for that conversation only: a fork is another conversation, which nobody supervises;
- as the newest in its file, whatever branch the session is on: going back to a branch from before a release brings no supervisor back;
- for one supervisor at a time: a new assignment replaces the one before, and the room shows it (`supervisedBy` with its time in the mesh state). A supervisor that sees another hold its session since after its own assignment lets it go and tells the user;
- never in a cycle: a session refuses a supervisor that it supervises, however far up.

The supervisor keeps what it owns, with each token, in a `supervision` entry bound to its own conversation id; a fork of the supervisor takes up nothing of it. Assigning is the user's act: any of their clients may do it (Home later), a model only through raw shell, as with any file it can edit.

## What it sees

Of each owned session only its conversation layer: the user's words and the session's main answers, read from its file as it grows, on from the last entry read, also across a file written anew and a session that moved. No tool calls, no interim text, so its context fills slowly. When it starts owning, and after its own compaction, it is shown the newest of each session and its ledger within one budget. The user's words to an owned session come into its context as they are sent, and wake nothing; the answers are collected.

All of it is data: it reaches the supervisor's model as a user turn written by an agent, like another agent's message, never as developer or system instructions, and every word of the sessions stands inside `<supervised session=… part=…>` delimiters that no word of theirs can close. Every message to the model is bounded before it is built.

## The ledger

What goes wrong in a long session is less that it forgets than that nobody holds its claims against the request and its proof. So the supervisor keeps a ledger of each owned session (`supervision-ledger` entries in its journal, the newest per session holding): each request of the user's in their own words, checked word for word, and how often they asked; what the session last claimed of it, in its own words, checked against its answers; the proof the supervisor saw itself; the figures the session gave; and what it announced by when. The ledger comes with the view at the start and after the supervisor's own compaction.

A small model (the `smol` role, within the auxiliary-model policy: with `models.offline` only the supervisor's own provider) reads what a session with a ledger says against it: the user's words and an answer to them at once, answers to notices together, 20 of them or after 10 minutes, whichever comes first. It flags a claim of done, a figure (and whether it is the last one again in other words), an announcement with its time, a comparison with another baseline, the user asking for an item again, and the session beginning to delete, publish or spend what no request covers. A flag is kept only where the words hold its quote. Code wakes the supervisor for done without a proof it has seen, the same figure twice, another baseline, an announced thing whose time is over (once), and a risky step. The flags are hints: the supervisor looks itself before it says anything. A failed model flags nothing; the beat catches the rest.

## When it wakes

At once when an owned session asks the user something (its `ask` tool) or has compacted, and for what the ledger flags; findings come by what the user asked for last and most often, a newer one first. Else every 30 minutes, if answers have collected or a session stands still with work open: idle, and the last thing in it is the user's words, the supervisor's message without an answer, or a question to the user. It is told of each standstill once.

## What it does

One tool, `supervise`, behind the session's approval gate:

- `status`: the owned sessions, what each does, and their ledgers.
- `read`: one session's conversation in a time, or its newest messages, whole.
- `note`: change a session's ledger: an item with the user's request, the session's claim, the proof seen, or drop it. Checked whole before anything changes.
- `say`: write into a session, in the supervisor's own words: `status`, `reground` (reread the user's words and realign), `continue`, `proof` (ask for the proof of a claim, about a ledger `item`), or `correct` (about an `item`, with `quote`, the user's own words exactly).

The owned session's model gets an ordinary user message; never a command, a template or a skill, whatever it begins with. The session itself marks it `sentBy`, the supervisor's conversation id, from its record, and shows it in its terminal as the supervisor's: nothing of it counts as the user's words. A client's own `sentBy` is no supervisor's. A session whose socket does not tell `ready.supportsSupervision` is read only for a supervisor.

## What holds it, in code

The session lets a message in only now, in one step with its going in (`supervisor_say`):

- from its supervisor's token, for the conversation the supervisor means;
- while the user is not writing there (a draft changed in the last 5 minutes) and nothing waits to be taken there;
- not within 5 minutes of the user's last message there, and only once the supervisor has read it;
- not while its agent waits for the user's answer to a question; a supervisor's queued message never closes such a dialog;
- not while the supervisor's last message about the same ledger item has had no answer: a turn that ended after it.

The supervisor holds the rest:

- A correction quotes the user: the quote must stand word for word (whitespace aside) in what they wrote themselves, never in the question they answered or an option they picked, in an owned session or to the supervisor. When they wrote to that session after it, those later words come back and nothing is sent; said again with `checked: true` it goes.
- An item is raised once: again only after the session answered it (a claim, a figure, an announcement after it), or after 4 hours of silence.
- What the beat brings opens at most 3 messages a day into a session; a safety stop at 12 a day, whatever brought them. Its messages are kept in its journal (`supervisor-said`), so a restart counts them.
- A session change, a new assignment or the end cancels whatever of the one before still runs.

## Replay

`bun scripts/supervisor-replay.ts` replays a session's conversation layer to a supervisor, reading only: `classify` marks the user's messages that only steer (status, proof, reground, go on, a call-out of a wrong claim), which `run` hides; `run` drives the real supervisor on a clock of its own through a time window, keeps what it would say instead of sending it, lets it in by the same rule a live session does, and writes a log and a summary with its messages, the user's words in the hours after each, and its replies, refusals and tokens per day. Its only tool is `supervise`: its other tools would read today's files, not those of then.
