/** @jsxImportSource @oh-my-pi/pi-tui */
/** `omoi`: Home on this terminal, over a hub of its own. */
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import type { CursorShape } from "@oh-my-pi/pi-tui/driver/io";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { HubLink } from "../home/hub-link";
import { tmuxWorkspace } from "../home/tmux";
import { Hub } from "../remote/hub";
import { type FullscreenShell, runStandalone } from "../ui/apps/fullscreen";
import { Home } from "../ui/apps/home/home";
import { HomeModel } from "../ui/apps/home/model";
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
 * While Home runs, the terminal reports the mouse as the window beside the sidebar needs it, and draws the cursor as
 * its program asked while the user is in it.
 */
function followWindow(shell: FullscreenShell, model: HomeModel): () => void {
	return createRoot(dispose => {
		effect(() => shell.host?.setMouse(model.shown()?.screen.mouseTracking() ?? "click"));
		effect(() => {
			const screen = model.focus() === "window" ? model.shown()?.screen : undefined;
			shell.host?.driver.setCursorShape(CURSOR_SHAPES[screen?.cursorStyle() ?? 0] ?? "default");
		});
		return dispose;
	});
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
	let model: HomeModel | undefined;
	// Also when the terminal goes away, as with a lost SSH connection, or the process is told to end.
	const unregister = postmortem.register("home", () => model?.close());
	try {
		// Tern has no native Home yet: it draws Home's rows, as any terminal does.
		await runStandalone({ title: "Omoi", ownsScreen: true, rowsOnly: true }, ({ shell, columns, rows }) => {
			const done = Promise.withResolvers<void>();
			const driver = shell.host?.driver;
			const home = new HomeModel({
				hub: link,
				workspace,
				cwd: process.cwd(),
				size: { columns, rows },
				copy,
				pass,
				quit: done.resolve,
				reportsFrames: driver?.onPresented !== undefined,
			});
			model = home;
			home.run();
			const stop = followWindow(shell, home);
			// What the user sees is what went to the terminal: a frame held back over a slow line was not seen.
			const unpresented = driver?.onPresented?.(() => home.presented());
			return {
				view: () => <Home model={home} rows={rows} />,
				done: done.promise,
				mouse: "click",
				dispose: () => {
					stop();
					unpresented?.();
					home.dispose();
				},
			};
		});
	} finally {
		// A window Home sized gets its own size back.
		await model?.close();
		unregister();
		link.close();
		hub.stop();
	}
}
