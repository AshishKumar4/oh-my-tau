/** The bounds a reader of local history takes: a time of day among them. */
import { describe, expect, it } from "bun:test";
import { instantAt } from "@oh-my-pi/pi-coding-agent/session/time-window";

describe("an instant a reader names", () => {
	it("reads a time of day as today's, or yesterday's while today's is still to come", () => {
		const now = new Date(2026, 11, 29, 21, 0).getTime();
		expect(instantAt("20:20", now)).toBe(new Date(2026, 11, 29, 20, 20).getTime());
		expect(instantAt("22:05", now)).toBe(new Date(2026, 11, 28, 22, 5).getTime());
		expect(instantAt("7:05", now)).toBe(new Date(2026, 11, 29, 7, 5).getTime());
		expect(instantAt("24:00", now)).toBeUndefined();
	});
});
