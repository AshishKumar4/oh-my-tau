/** When the next step of a view may go, and when its client is gone, from the acks alone. */
import { expect, it } from "bun:test";
import { STALL_MS, StepWindow } from "../../src/remote/view";

it("measures the round trip as the shortest of the last ten seconds, sample by sample", () => {
	const window = new StepWindow(0);
	let n = 0;
	/** A step that leaves at `at` and is acknowledged `ms` later. */
	const trip = (at: number, ms: number) => {
		window.sent(++n, at);
		window.ack(n, at + ms);
	};
	trip(0, 50);
	for (let at = 1_000; at <= 10_000; at += 1_000) trip(at, 60);
	expect(window.roundTrip(10_040)).toBe(50);
	// The 50 ms is older than ten seconds now: the 60 ms of since stand, not one slow ack that came last.
	trip(10_500, 500);
	expect(window.roundTrip(11_000)).toBe(60);
	// Nothing measured for ten seconds: no round trip, and two steps may go, no more.
	expect(window.roundTrip(40_000)).toBeUndefined();
	window.sent(++n, 40_000);
	window.sent(++n, 40_001);
	expect(window.mayGo(40_002)).toBe(false);
});

it("lets more steps go on a long network while the oldest left less than a round trip ago", () => {
	const window = new StepWindow(0);
	window.sent(1, 0);
	window.ack(1, 200);
	window.sent(2, 1_000);
	window.sent(3, 1_017);
	expect(window.mayGo(1_100)).toBe(true);
	expect(window.mayGo(1_251)).toBe(false);
});

it("counts the time without an answer from the client's last ack", () => {
	const window = new StepWindow(0);
	window.sent(1, 0);
	window.sent(2, 1);
	expect(window.stallAt()).toBe(STALL_MS);
	// An ack of the first, late but in time: the second left long ago, and the client is not gone for that.
	window.ack(1, 14_999);
	expect(window.stallAt()).toBe(14_999 + STALL_MS);
	window.ack(2, 15_000);
	expect(window.stallAt()).toBeUndefined();
	// A step that leaves long after the last ack counts from when it left.
	window.sent(3, 40_000);
	expect(window.stallAt()).toBe(40_000 + STALL_MS);
});
