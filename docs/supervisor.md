# Supervisor sessions

For what a supervisor does for you, how to begin and what it costs, see [Supervising your sessions](./supervising.md).

A supervisor is an ordinary terminal session that owns other sessions and keeps them on what the user asked, as the user would by hand: it asks for status, has them reread the user's words, tells them to go on, and corrects their course with the user's own words. A supervisor is a session like any other: it may have a supervisor of its own, whose wakes it answers like any session.

## Who supervises whom

Sessions go by their title, else by their folder; two of one name go by it with the end of their id (the start of an id is its time, the same for sessions started together). A name picks a session only when it names exactly one; a number of `/supervise` is the session its last list showed by it, refused once that one no longer runs; an id the supervisor no longer owns names no other.

The supervised session knows; nobody else decides. `/supervise` in the supervisor lists the running sessions; `/supervise 1, 3` or `/supervise api, web` asks each of those, through its own socket (`supervise_assign`), to take this conversation as its supervisor, naming the conversation it means and the supervisor it takes over from, as the user saw them; `/supervise off` lets go of all (`supervise_release`). Omoi Home (`s` on a session) and the apps ask the supervisor for one session more or less (`supervise_own`), which then does the same. The session checks both, and again once its file is there, then writes a `supervised-by` entry naming its own conversation id, the supervisor's, and since when, and gives the supervisor a token. That record holds:

- for that conversation only: a fork is another conversation, which nobody supervises;
- as the newest in its file, whatever branch the session is on: going back to a branch from before a release brings no supervisor back;
- for one supervisor at a time: a new assignment replaces the one before, and the room shows it (`supervisedBy` with its time in the mesh state). A supervisor that sees another hold its session since after its own assignment lets it go and tells the user;
- for that supervisor's conversation only: its messages carry its conversation id beside the token, so a fork of the supervisor, which copied the token, is not it;
- never for itself: a session refuses a supervisor it stands above, as the room's `supervisedBy` shows the line up from that supervisor, checked when it is assigned. A circle through a session that does not run is not seen.

The supervisor keeps what it owns, with each token, in a `supervision` entry bound to its own conversation id; a fork of the supervisor takes up nothing of it. A session it let go of while that did not run is told once it runs again. Every client connected to a session is the user's, so assigning needs nothing more: any of their clients may do it (Home later), a model only through raw shell, as with any file it can edit.

## What it sees

Of each owned session only its conversation layer: the user's words and the session's main answers, read from its file as it grows, on from the last entry read, also across a file written anew and a session that moved. No tool calls, no interim text, so its context fills slowly. When it starts owning, and after its own compaction, it is shown the newest of each session and its ledger within one budget. The user's words to an owned session come into its context as they are sent, and wake nothing; the answers are collected.

All of it is data: it reaches the supervisor's model as a user turn written by an agent, like another agent's message, never as developer or system instructions, and every word of the sessions stands inside `<supervised session=… part=…>` delimiters that no word of theirs can close. One budget bounds every input before it is built: the view and its ledger, the user's words, the wakes, a `read`, and the small model's input, which reads long stretches in parts. The user's newest words to a session stand in the view however old they are; the supervisor has read them once they stood whole in the input of a call of its model, as the session holds it when the reply begins, or in a tool result before it; one shown cut is a `read` away.

## The ledger

What goes wrong in a long session is less that it forgets than that nobody holds its claims against the request and its proof. So each owned session has a ledger (`supervision-ledger` entries in the supervisor's journal, the newest per session holding): each request of the user's in their own words, and how often they asked; what the session last claimed of it, in its own words; the proof the supervisor saw itself; the figures the session gave; and what it announced, when, and by when. The requests come in by code, not by the supervisor's memory: a small model reads every message of the user's to the session, whole, a long one in pieces, from the ledger's own cursor (at the first supervision, every word of the user's in the session), and each request goes in, new under a name it gives, or as an item asked again (which counts, and opens a closed one); what the user withdraws closes. The supervisor merges items that are one request and closes what is settled, but leaves none out: a closed item leaves the view, and older items sink to a line of names. The ledger comes with the view at the start and after the supervisor's own compaction.

The small model (the `smol` role, within the auxiliary-model policy: with `models.offline` only the supervisor's own provider) reads the session's answers against the ledger too: an answer to the user at once, answers to notices together, 20 of them or after 10 minutes, whichever comes first. It flags a claim of done (one that names no item, "Done. All tests pass.", claims every part of the user's last request it answers), an answer that leaves out what the user asked to be told without saying why, a figure (and whether it is the last one again in other words), an announcement with its time, a comparison with another baseline, and the session beginning to delete, publish or spend what no request covers. Each flag names the message it comes from, and is kept only where that message holds its quote and is said by whom its kind needs: for a request or a withdrawal the user's own words, never a question they answered or an option label they chose; for the rest the session's answer. Flags apply in the order of their messages, so the same words asked, withdrawn and asked again leave the item open. The cursor moves past a message only once all of it was read, and how far a long one was read is kept by its id, also over a restart, until that message is read to its end; a session found again at another file is read on from the cursor; a read that did not happen (no model, a failed call, an answer that is no flags) leaves it unread for the next try ten minutes on, and the user hears of it once. Code wakes the supervisor for done without a proof it has seen, the same figure twice, another baseline, an announced thing whose time is over (once), and a risky step. The flags are hints: the supervisor looks itself before it says anything. A failed model flags nothing; the beat catches the rest.

## When it wakes

At once when an owned session asks the user something (its `ask` tool) or has compacted, and for what the ledger flags of a request the user made in the last day; a finding of an older item and a risky step come with the next beat. Findings come by what the user asked for last and most often, a newer one first. What goes in is only what is new: a wake shows the ledger items that moved since the supervisor last saw them whole, never the ledger again; the whole ledger comes only when it starts owning and after its own compaction, which it makes once its context fills a quarter of its model's window. Else every 30 minutes, if answers have collected or a session stands still with work open: idle, and the last thing in it is the user's words, the supervisor's message without an answer, or a question to the user. It is told of each standstill once.

## What it does

One tool, `supervise`, behind the session's approval gate:

- `status`: the owned sessions, what each does, and their ledgers in short, an item in a line, the closed ones counted; with a session and an `item`, that item whole.
- `read`: one session's conversation in a time, or its newest messages, whole.
- `note`: change a session's ledger: an item with the user's request, the session's claim (its words as the supervisor was shown them, a question it asked the user too), the proof seen; `merge` it into another item; `close` it, with why. All changes in one call (`notes`), checked whole before anything changes; it answers with the items it changed.
- `say`: write into a session, in the supervisor's own words: `status`, `reground` (reread the user's words and realign), `continue`, `proof` (ask for the proof of a claim, about a ledger `item`), or `correct` (about an `item`, with `quote`, the user's own words exactly).

The owned session's model gets an ordinary user message; never a command, a template or a skill, whatever it begins with. The session itself marks it `sentBy`, the supervisor's conversation id, from its record, and shows it in its terminal as the supervisor's: nothing of it counts as the user's words. A client's own `sentBy` is no supervisor's. A session whose socket does not tell `ready.supportsSupervision` is read only for a supervisor.

## What holds it, in code

The session lets a message in only now, in one step with its going in (`supervisor_say`):

- from its supervisor, by its conversation id and its token, for the conversation the supervisor means;
- while the user is not writing there (a draft changed in the last 5 minutes) and nothing waits for the agent there: the line `status.waiting` tells (held and delivering messages too), a steer being prepared, or a numbered message on its way;
- not within 5 minutes of the user's last message there, and only once the supervisor has read it;
- not while its agent waits for the user's answer to a question; a supervisor's queued message never closes such a dialog;
- not while the supervisor's last message about the same ledger item has had no answer: a turn that ended after it.

A refusal of these kinds passes by itself, and the session says how: with its next answer, or at a time (the quiet time, a draft left alone). The supervisor remembers it with its item and is woken once it passed, with what it sees then, to decide anew; code never sends it. It is told so, and neither sleeps nor polls. The session's answer to a supervisor's message about an item wakes it as well: the answer that ended the turn the message went into, which the conversation marks with the numbers of every supervisor's message before it. A refusal because the user's newest words are unread passes by nothing of the session's: the supervisor reads them.

Its terminal shows a supervisor's message as the supervisor's from its first row on, live and resumed, under "supervisor" and whole, as the user's own prompt is, and says quietly when a supervision begins and when it ends. A suggested next message in an empty composer is no draft of the user's.

A message has its number on every try: one the session took, on its way or written, is answered as taken, once; one let in whose delivery failed is let in anew. One whose answer was lost goes again with its number before anything new, with the user's words it was written against: if they wrote since, it is refused, not delivered late. It belongs to its assignment: after one that ended, it is dead.

The supervisor holds the rest:

- A correction quotes the user: the quote must stand word for word (whitespace aside) in what they wrote themselves, never in the question they answered or an option they picked, in an owned session or to the supervisor. When they wrote to that session after it, those later words come back and nothing is sent; said again with `checked: true` it goes.
- An item is raised once: again only after the session answered it (a claim, a figure, an announcement made after it), or the user asked for it again. Time alone does not.
- What the beat brings opens at most 3 messages a day into a session; a safety stop at 12 a day, whatever brought them. Its messages are kept in its journal (`supervisor-said`), so a restart counts them.
- A session change, a new assignment or the end cancels whatever of the one before still runs, and nothing of it is written once the journal is open on another conversation. An assignment, a release or a message asks right before it goes, once the line to the session is open, whether it is still current; when not, nothing goes, and what an assignment cut short had already been given is let go of again. A message checks its item again after its last look, so one the user withdrew meanwhile is not raised.

## Replay

`bun scripts/supervisor-replay.ts` replays a session's conversation layer to a supervisor, reading only: `classify` marks the user's messages that only steer (status, proof, reground, go on, a call-out of a wrong claim), which `run` hides; `run` drives the real supervisor on a clock of its own through a time window, keeps what it would say instead of sending it, lets it in by the same rule a live session does, and writes a log and a summary with its messages, the user's words in the hours after each, and its replies, refusals and tokens per day. Its only tool is `supervise`: its other tools would read today's files, not those of then.
