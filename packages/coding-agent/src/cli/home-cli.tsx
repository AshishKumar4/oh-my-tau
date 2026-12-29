/** @jsxImportSource @oh-my-pi/pi-tui */
/** `omoi`: Home on this terminal, over a hub of its own. */
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import type { CursorShape } from "@oh-my-pi/pi-tui/driver/io";
import { logger } from "@oh-my-pi/pi-utils";
import { HubLink } from "../home/hub-link";
import { tmuxWorkspace } from "../home/tmux";
import type { Workspace } from "../home/workspace";
import { Hub } from "../remote/hub";
import { type FullscreenShell, runStandalone } from "../ui/apps/fullscreen";
import { Home } from "../ui/apps/home/home";
import { HomeModel, type HomeRow } from "../ui/apps/home/model";
import { PaneScreen } from "../ui/apps/home/pane-screen";
import { copyToClipboard, isClipboardTerminalLocal } from "../utils/clipboard";

/** Onto the clipboard of the user's terminal, also over SSH; and of this PC's desktop when that is the one they see. */
function copy(text: string): void {
	void copyToClipboard(text, { terminalOnly: !isClipboardTerminalLocal(), passthrough: true });
}

/** What a program in a pane copies: the user's terminal decides whether to take it, as when tmux passes it on. */
function pass(text: string, selections: string): void {
	void copyToClipboard(text, { terminalOnly: true, passthrough: true, selections });
}

/** DECSCUSR as the driver names cursors: blinking or not is the terminal's own. */
const CURSOR_SHAPES: readonly CursorShape[] = ["default", "block", "block", "underline", "underline", "bar", "bar"];

/**
 * Opens the window of `row` within Home, under the line Home draws above it, in all the room but that line; settles
 * once the user is back. Meanwhile the terminal reports the mouse and draws the cursor as the pane's program asked.
 */
async function openWithin(
	shell: FullscreenShell,
	workspace: Workspace,
	model: HomeModel,
	row: HomeRow,
	size: { columns: () => number; rows: () => number },
): Promise<void> {
	if (!row.pane) return;
	const pane = workspace.open(row.pane, { columns: size.columns(), rows: size.rows() - 1 }, pass);
	const screen = new PaneScreen(pane, model.selections);
	model.opened.set({ screen, row });
	const host = shell.host;
	const stop = createRoot(dispose => {
		effect(() => pane.resize(size.columns(), size.rows() - 1));
		effect(() => host?.setMouse(screen.mouseTracking()));
		effect(() => host?.driver.setCursorShape(CURSOR_SHAPES[screen.cursorStyle()] ?? "default"));
		return dispose;
	});
	try {
		await pane.closed;
	} finally {
		stop();
		host?.setMouse("click");
		host?.driver.setCursorShape("default");
		model.opened.set(undefined);
	}
}

export async function runHome(): Promise<void> {
	const hub = new Hub();
	hub.start();
	const link = new HubLink(receive => {
		const client = hub.connect(text => {
			receive(text);
			return true;
		});
		return { send: text => client.receive(text), close: () => client.close() };
	});
	const workspace = tmuxWorkspace();
	workspace
		.tidy()
		.catch(error =>
			logger.warn("Could not give windows an earlier Home sized their own size back", { error: String(error) }),
		);
	try {
		await runStandalone({ title: "Omoi", ownsScreen: true }, ({ shell, columns, rows }) => {
			const done = Promise.withResolvers<void>();
			const model: HomeModel = new HomeModel({
				hub: link,
				workspace,
				cwd: process.cwd(),
				open: row => openWithin(shell, workspace, model, row, { columns, rows }),
				copy,
				quit: done.resolve,
			});
			model.run();
			return {
				view: () => <Home model={model} rows={rows} />,
				done: done.promise,
				mouse: "click",
				dispose: () => model.dispose(),
			};
		});
	} finally {
		link.close();
		hub.stop();
	}
}
