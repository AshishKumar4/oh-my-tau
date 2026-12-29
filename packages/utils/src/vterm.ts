/** Behavior-compatible reimplementation of @xterm/headless's used surface. */
export * from "./vterm/buffer";
export * from "./vterm/query-responder";
export * from "./vterm/sgr";
export * from "./vterm/terminal";
export * from "./vterm/tmux-text";

import { Terminal } from "./vterm/terminal";

const vterm = { Terminal };
export default vterm;
