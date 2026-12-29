/** @jsxImportSource @oh-my-pi/pi-tui */
/** `omoi`: Home on this terminal, over a hub of its own. */
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { logger } from "@oh-my-pi/pi-utils";
import { HubLink } from "../home/hub-link";
import { tmuxWorkspace } from "../home/tmux";
import type { WindowHeader, Workspace } from "../home/workspace";
import { Hub } from "../remote/hub";
import { runStandalone } from "../ui/apps/fullscreen";
import { Home } from "../ui/apps/home/home";
import { HomeModel, type HomeRow } from "../ui/apps/home/model";

/** How often the line above an open window is brought up to date. */
const HEADER_MS = 1_000;

function headerOf(row: HomeRow, model: HomeModel): WindowHeader {
	const theme = currentTheme();
	return {
		title: row.name,
		detail: row.topic,
		news: model.newsBeside(row),
		colors: {
			ground: theme.hex("selectedBg"),
			ink: theme.hex("text"),
			soft: theme.hex("muted"),
			accent: theme.hex("accent"),
		},
	};
}

/** Settles once the user is back from the window of `row`. */
async function stayIn(workspace: Workspace, screen: string, row: HomeRow, model: HomeModel): Promise<void> {
	let header = headerOf(row, model);
	const open = workspace.open(screen, header);
	const timer = setInterval(() => {
		const next = headerOf(model.latest(row) ?? row, model);
		if (Bun.deepEquals(next, header)) return;
		header = next;
		open.show(header);
	}, HEADER_MS);
	try {
		await open.closed;
	} finally {
		clearInterval(timer);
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
	workspace.tidy().catch(error => logger.warn("Could not tidy what an earlier Home left", { error: String(error) }));
	try {
		await runStandalone({ title: "Omoi", ownsScreen: true }, ({ shell, rows }) => {
			const done = Promise.withResolvers<void>();
			const model: HomeModel = new HomeModel({
				hub: link,
				workspace,
				cwd: process.cwd(),
				open: async row => {
					const { screen } = row;
					if (screen && shell.host) await shell.host.suspend(() => stayIn(workspace, screen, row, model));
				},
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
