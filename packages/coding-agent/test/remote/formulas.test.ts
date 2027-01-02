/**
 * Formulas reach a client as it reads them: as written, to one that draws them (`math` in its follow), and as the
 * terminal writes them, in Unicode, to an older app.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { MeshPeer } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { OpenSession } from "@oh-my-pi/pi-coding-agent/remote/open-session";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

type Frame = Record<string, unknown>;

const REPLY =
	"For each $k \\ge 2$ the gate is\n$$\\gamma_k = \\sigma\\!\\left(\\frac{a}{\\sqrt{d}}\\right), \\qquad z = \\gamma_k\\,\\Delta$$\nand `$x$` stays code.";
const THOUGHT = "So $a \\le b$.";
const ASKED = "Is $x^2$ right?";

/** The texts of the entries a frame carries: each block's text or thought. */
function texts(frame: Frame | undefined): string[] {
	const data = frame?.data;
	const entries = isRecord(data) ? (Array.isArray(data.entries) ? data.entries : [data.entry]) : [];
	return entries.flatMap(entry => {
		const content = isRecord(entry) && isRecord(entry.message) ? entry.message.content : undefined;
		if (typeof content === "string") return [content];
		return Array.isArray(content) ? content.filter(isRecord).map(block => String(block.text ?? block.thinking)) : [];
	});
}

describe("formulas through omp remote", () => {
	let home: TempDir;
	let file: string;

	const line = (id: string, parentId: string | null, message: object) =>
		JSON.stringify({ type: "message", id, parentId, timestamp: "2027-01-02T00:00:00.000Z", message });

	beforeEach(async () => {
		home = TempDir.createSync("@pi-formulas-");
		file = home.join("conversation.jsonl");
		await Bun.write(
			file,
			[
				line("a", null, { role: "user", content: ASKED }),
				line("b", "a", {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: THOUGHT },
						{ type: "text", text: REPLY },
					],
				}),
			].join("\n") + "\n",
		);
	});

	afterEach(() => home.remove());

	/** What a client that follows so, and then asks for the reply whole, gets. */
	async function follow(math: boolean | undefined): Promise<{ page: string[]; whole: string[] }> {
		const frames: Frame[] = [];
		let heard = Promise.withResolvers<void>();
		const peer = (): MeshPeer => ({
			pid: 1,
			project: home.path(),
			sessionFile: file,
			sessionId: "s",
			status: "idle",
			agents: [],
		});
		const open = new OpenSession(
			peer,
			() => undefined,
			json => {
				frames.push(JSON.parse(json));
				heard.resolve();
				heard = Promise.withResolvers<void>();
				return true;
			},
			() => {},
		);
		const answer = async (id: string): Promise<Frame> => {
			for (;;) {
				const found = frames.find(frame => frame.id === id);
				if (found) return found;
				await heard.promise;
			}
		};
		try {
			open.receive({ type: "follow", id: "follow", math });
			const page = texts(await answer("follow"));
			open.receive({ type: "get_entry", id: "entry", entryId: "b" });
			return { page, whole: texts(await answer("entry")) };
		} finally {
			open.close();
		}
	}

	it("gives a client that draws them the formulas as written, backslashes and all", async () => {
		const { page, whole } = await follow(true);
		expect(page).toEqual([ASKED, THOUGHT, REPLY]);
		expect(whole).toEqual([THOUGHT, REPLY]);
	});

	it("ends a page before a formula it would cut, for either kind of client", async () => {
		// The page keeps 20 000 characters of a text: the formula starts before them and ends after.
		const words = "a ".repeat(9_995);
		const long = line("c", "b", {
			role: "assistant",
			content: [{ type: "text", text: `${words}$\\frac{a}{b}$ and on` }],
		});
		await Bun.write(file, `${await Bun.file(file).text()}${long}\n`);
		for (const math of [true, undefined]) {
			const { page } = await follow(math);
			expect(page.at(-1)).toBe(words);
		}
	});

	it("gives an older app the model's formulas as the terminal writes them, and code and the user's words as they are", async () => {
		const { page, whole } = await follow(undefined);
		const [asked, thought, reply] = page;
		expect(asked).toBe(ASKED);
		expect(thought).toBe("So a ≤ b.");
		expect(reply).toStartWith("For each k ≥ 2 the gate is\n");
		expect(reply).not.toContain("\\ge");
		expect(reply).not.toContain("\\frac");
		expect(reply).toEndWith("\nand `$x$` stays code.");
		expect(whole).toEqual([thought!, reply!]);
	});
});
