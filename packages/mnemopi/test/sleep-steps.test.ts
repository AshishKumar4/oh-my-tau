import { describe, expect, it } from "bun:test";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { owned } from "./helpers/Umnemopi1";

const OLD = () => new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
const NOTES = [
	"Orchid deployment requires the violet release branch.",
	"Jasmine releases require signed artifacts.",
	"Cobalt backup requires quarterly recovery drills.",
	"Orchid staging mirrors the violet release branch nightly.",
	"Cobalt drills restore the quarterly backup into staging.",
	"Jasmine artifacts are signed by the release key.",
];

function bank(): Mnemopi {
	const memory = new Mnemopi({ dbPath: ":memory:", noEmbeddings: true, llm: false });
	NOTES.forEach((note, index) =>
		memory.remember(note, { source: index % 2 === 0 ? "retain" : "learn", timestamp: OLD() }),
	);
	return memory;
}

const episodes = (memory: Mnemopi) =>
	(memory.db.query("SELECT content FROM episodic_memory ORDER BY content").all() as { content: string }[]).map(
		row => row.content,
	);
const edges = (memory: Mnemopi) =>
	(memory.db.query("SELECT COUNT(*) AS n FROM graph_edges").get() as { n: number } | null)?.n ?? 0;

describe("sleep in steps", () => {
	it("leaves the bank as a sleep at once does, writing at most one summary a step", () => {
		using atOnce = owned(bank());
		using stepped = owned(bank());
		const whole = atOnce.sleep();
		expect(whole.summaries_created).toBeGreaterThan(0);
		expect(edges(atOnce)).toBeGreaterThan(0);

		const steps = stepped.sleepSteps();
		let written = episodes(stepped).length;
		let result: ReturnType<Mnemopi["sleep"]> | undefined;
		for (;;) {
			const step = steps.next();
			const now = episodes(stepped).length;
			expect(now - written).toBeLessThanOrEqual(1);
			written = now;
			if (step.done) {
				result = step.value;
				break;
			}
		}

		expect(result?.items_consolidated).toBe(whole.items_consolidated);
		expect(result?.summaries_created).toBe(whole.summaries_created);
		expect(episodes(stepped)).toEqual(episodes(atOnce));
		expect(edges(stepped)).toBe(edges(atOnce));
	});
});
