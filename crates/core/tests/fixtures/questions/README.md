# Answers the core builds, checked by the PC

`forms.json`: forms as the PC sends them (`form_fields`, made by its own `parseHtmlForm` from `html`), what the user
chose and wrote (`choices`, `texts`; `"\u0000other"` is the own answer), and the `data` of the answer. The core must
build exactly that answer (`crates/core/src/question.rs`), and the PC's own parser (`rpc-mode.ts`
`parseFormDialogResponse`) must accept it and read the same form from `html`
(`packages/coding-agent/test/rpc-extension-ui.test.ts`). A case is added to the file by hand, with its form's `request`
as `parseHtmlForm` makes it; the PC's test fails where the two differ.
