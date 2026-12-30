# Supervising your sessions

A supervisor is one terminal session that keeps other sessions on what you asked of them, the way you would by hand. How it works inside is in [Supervisor sessions](./supervisor.md).

## What it does for you

- It keeps a list of your requests for each session, made from your own words, so that none is forgotten.
- It reads what each session says. A claim of "done" it checks against the files and the runs before it believes it.
- It notices what you would: done without proof, a part of your request left out, a figure that does not move, a promise past its time, a session that stopped with work open, a session that begins to delete, publish or spend what you did not ask for.
- When it helps, it writes into the session: it asks for the status or the proof, has the session reread your words, tells it to go on, or corrects it with your own words. Most of the time it says nothing.

## How to begin

1. Open a new terminal session for supervising. It does nothing else.
2. Type `/supervise`. It lists the sessions running on this computer, with numbers, and says which are idle or working.
3. Type `/supervise 1, 3`, or the names, to take those sessions. `/supervise off` lets go of all. Taking a session another supervisor holds asks you first.

Take the sessions doing long work you would otherwise check on yourself. A supervised session cannot supervise others, and a supervisor cannot be supervised.

It thinks on the model of the `supervisor` role, else of the `slow` role, whatever you set there. A small model reads each answer against your requests, on the `smol` role, whatever you set there. To give the supervisor a model of its own, set `modelRoles.supervisor`.

## What it will never do

- Write while you are writing in that session, within 5 minutes of your last message there, or before it has read your newest words.
- Close a question the session asked you.
- Send a command or a skill: what it writes goes in as plain words.
- Quote you with words you did not write yourself.
- Raise the same request again before the session answered it or you asked for it again.
- Send a refused message later by itself: once the session is free, it is woken and decides anew.
- Write more than 3 messages a day into a session on its own initiative, or more than 12 a day in all.

It has the tools of any session, so it can read files and run checks itself. It is meant to work through its words to your sessions, not to do their work.

## What you see

- In a supervised session, a quiet line when it begins ("Supervised by …") and when it ends ("No longer supervised by …").
- Its messages stand there as a "supervisor" card, whole, never as your own prompt.
- In the supervisor, what it reads of the sessions, its list of your requests for each, and what it tells you.

## What it costs

- It reads each session's words and answers, not its tools and their output, and mostly from the prompt cache, which costs a fraction of fresh input.
- The cost grows with how much the sessions say: a quiet session costs little, a busy one more.
- On a large model, count on roughly ten to twenty dollars a day at API prices for a session that works around the clock.
- A smaller model in `modelRoles.supervisor` costs less. The small model's reads add little.
