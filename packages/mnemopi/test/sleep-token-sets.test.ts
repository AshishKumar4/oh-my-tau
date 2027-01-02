import { expect, it } from "bun:test";
import { updateWorking } from "@oh-my-pi/pi-mnemopi/core/beam/store";
import type { BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { type ContentTokens, EpisodicGraph } from "@oh-my-pi/pi-mnemopi/core/episodic-graph";
import { closeQuietly } from "@oh-my-pi/pi-mnemopi/db";
import { beamState } from "./helpers/Umnemopi1";

function insertWorking(session: BeamMemoryState, id: string, content: string): void {
	const now = new Date().toISOString();
	session.db.run(
		`INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, veracity, scope, memory_type, created_at)
		 VALUES (?, ?, 'conversation', ?, ?, 0.7, 'true', 'session', 'unknown', ?)`,
		[id, content, now, session.sessionId, now],
	);
}

it("links a sleep's summary by the content each memory has when it is ingested, edited by another session or not", () => {
	const sleeping = beamState("a");
	const other = beamState("b", sleeping.db);
	try {
		insertWorking(other, "was_related", "The database migration finished on staging");
		insertWorking(other, "was_unrelated", "Fresh vegetables were bought at the market");
		insertWorking(other, "unchanged", "The database migration finished on the replica");
		const graph = new EpisodicGraph({ db: sleeping.db });
		// The sleep tokenizes every memory before it claims its rows.
		const tokenSets = new Map<string, ContentTokens>();
		graph.fillTokenSets(tokenSets);
		// Then the other session edits two of them (`memory_edit update`), before the summary is linked.
		expect(updateWorking(other, "was_related", "Fresh vegetables were bought at the market")).toBe(true);
		expect(updateWorking(other, "was_unrelated", "The database migration finished on staging")).toBe(true);

		const summary = graph.ingestMemory("The database migration finished on production", "summary", {
			sessionId: "a",
			linkExisting: true,
			tokenSets,
		});
		const related = summary.edges
			.filter(edge => edge.source === "summary" && edge.edgeType === "related_to")
			.map(edge => edge.target)
			.sort();
		expect(related).toEqual(["unchanged", "was_unrelated"]);
	} finally {
		closeQuietly(sleeping.db);
	}
});
