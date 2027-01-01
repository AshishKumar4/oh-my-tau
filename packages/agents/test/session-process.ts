/**
 * A session process of its own for the tests that kill it: it serves a session on a stand-in whose store is a file,
 * as `omp agent-session` serves one. The test steers the stand-in by lines on stdin, and hears where the session is
 * by lines on stdout.
 *
 * argv[2], as JSON: `{ cwd, sessionDir, file?, endpoint, store, standIn? }`. On stdin: `{ "mishap": … }` for the
 * next input sent, `{ "end": true }` to end the running turn, `{ "open": true }` to let a slow `open` answer.
 * Each command carries an `id`, told back as `{ "told": id }` once it is done. On stdout: `{ "state": … }` each time
 * the session tells its state, the first once it serves; `{ "hung": id }` when a mishap left an input hanging.
 */
import { isRecord, readLines } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { forkConversation, openConversation, serveSession } from "../src/session/serve";
import { type Mishap, StandIn, type StandInOptions, StandInStore } from "./stand-in";

interface ProcessConfig {
	cwd: string;
	sessionDir: string;
	file?: string;
	/** The saved session to copy, instead of `file`. */
	fork?: string;
	endpoint: string;
	store: string;
	standIn?: Omit<StandInOptions, "opens"> & { slowOpen?: boolean; startFails?: boolean };
}

const config: ProcessConfig = JSON.parse(process.argv[2] ?? "{}");
const opening = Promise.withResolvers<void>();
if (!config.standIn?.slowOpen) opening.resolve();
const store = new StandInStore(config.store);
const agents: StandIn[] = [];
const mishaps: Mishap[] = [];
const say = (line: object): void => {
	process.stdout.write(`${JSON.stringify(line)}\n`);
};

async function openSession(): Promise<SessionManager> {
	if (config.fork) {
		const { fork, standIn } = config;
		return forkConversation(
			fork,
			async from => {
				const program = new StandIn(store, () => {}, standIn);
				if (standIn?.forkHangs) say({ forking: true });
				return program.fork(from.conversation);
			},
			store.source(!standIn?.keepsNoIds),
		);
	}
	if (!config.file) return SessionManager.create(config.cwd, config.sessionDir);
	try {
		return await openConversation(config.file);
	} catch (error) {
		// Another process has the conversation: this one says so and ends.
		say({ refused: error instanceof Error ? error.message : String(error) });
		process.exit(1);
	}
}
const sessionManager = await openSession();

void (async () => {
	for await (const bytes of readLines(Bun.stdin.stream())) {
		const command: unknown = JSON.parse(new TextDecoder().decode(bytes));
		if (!isRecord(command)) continue;
		const agent = agents.at(-1);
		if (command.mishap === "hangs" || command.mishap === "hangsBefore" || command.mishap === "refuses") {
			if (agent) agent.mishaps.push(command.mishap);
			else mishaps.push(command.mishap);
		}
		if (command.end === true) agent?.end();
		if (command.open === true) opening.resolve();
		// Done before the test sends anything more on the socket, which is another way in.
		say({ told: command.id });
	}
})();

await serveSession({
	name: "Stand-in",
	place: {
		endpoint: config.endpoint,
		tell: async state => say({ state, file: sessionManager.getSessionFile() }),
		forget: async () => {},
	},
	session: {
		kind: "stand-in",
		sessionManager,
		settings: { mode: { approval: "yolo", plan: false } },
		start: async onEvent => {
			if (config.standIn?.startFails) throw new Error("The stand-in is not installed");
			const agent = new StandIn(store, onEvent, {
				...config.standIn,
				opens: opening.promise,
				onHung: input => say({ hung: input.id }),
			});
			agent.mishaps.push(...mishaps.splice(0));
			agents.push(agent);
			return agent;
		},
	},
});
