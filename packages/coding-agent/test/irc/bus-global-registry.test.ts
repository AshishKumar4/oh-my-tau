import { afterEach, beforeEach, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

beforeEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it("delivers to an agent of the global registry that replaced the one there when the bus was built", async () => {
	const bus = IrcBus.global();
	AgentRegistry.resetGlobalForTests();
	const received: string[] = [];
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		status: "running",
		session: {
			deliverIrcMessage: async (message: { body: string }) => {
				received.push(message.body);
				return "injected";
			},
		} as never,
	});

	const receipt = await bus.send({ from: "Lane", to: "Main", body: "Step 1 done." });

	expect(receipt.outcome).toBe("injected");
	expect(received).toEqual(["Step 1 done."]);
});
