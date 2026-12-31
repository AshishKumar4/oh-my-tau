# A made-up conversation, as the Mac read it

`make.py` writes `conversation.json`: entries as the computer's hub sends them, with every kind the apps read. The
`.jsonl` files are what the Mac's Swift made of it on Dec 30, 2026, before reading moved to the shared core
(`tests/reading.rs` makes the same lines and compares them):

- `turns.jsonl`: turns, their thoughts, texts, events and steps with their facts, output and times;
- `rows.jsonl`, `rows-working.jsonl`: the rows of the list, the last turn over and while it runs;
- `steps.jsonl`: what a step's line says, as the Mac's views made it (title, command, language, file, files, seconds);
- `markdown.jsonl`: the Markdown blocks of every text; `colors.jsonl`: the colors of every code block.

Decided since, and written here so: tool output ends a line at "\r\n" as at "\n", so its trailing blank lines and
trailers go also with Windows line ends (the Mac kept them, as Swift's "\r\n" is one character): step `e002.1`.
