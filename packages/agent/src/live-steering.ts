/**
 * Agent side of provider live steering ({@link LiveSteering}).
 *
 * A provider that can put user input into the response it is streaming (OpenAI
 * Responses `response.steer`) pulls queued steering through a
 * {@link LiveSteeringChannel}. The loop records what the provider accepted right
 * after that response, so the transcript matches what the model saw; anything
 * it declined is injected at the next boundary like ordinary steering.
 */
import type { DeveloperMessage, LiveSteerClaim, LiveSteering, UserMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentMessage } from "./types";

/** Steering-queue access for one provider call, supplied by the agent loop. */
export interface LiveSteeringQueue {
	/** Resolves once steering is queued or `signal` aborts; never consumes. */
	wait(signal: AbortSignal): Promise<void>;
	/** Dequeues the next steering batch. */
	take(signal: AbortSignal): Promise<AgentMessage[]>;
	/**
	 * Provider view of `messages` appended to the in-flight call's context, or
	 * `undefined` when that view holds anything but user and developer input.
	 */
	toProvider(messages: AgentMessage[], signal: AbortSignal): Promise<(UserMessage | DeveloperMessage)[] | undefined>;
	/** See {@link LiveSteering.contextLost}. */
	contextLost(): void;
}

/** How a provider settled what it claimed. */
export interface SettledSteering {
	/** Delivered into its response. */
	accepted: AgentMessage[];
	/** Taken from the queue but not delivered. */
	deferred: AgentMessage[];
}

/** One provider call's {@link LiveSteering} source. */
export class LiveSteeringChannel implements LiveSteering {
	/** Settled since {@link takeSettled} was last read, in queue order. */
	#accepted: AgentMessage[] = [];
	#deferred: AgentMessage[] = [];
	#hasDeferred = false;
	#claiming = false;
	#ended: ((left: SettledSteering) => void) | undefined;
	readonly #queue: LiveSteeringQueue;

	constructor(queue: LiveSteeringQueue) {
		this.#queue = queue;
	}

	/** A claim is on its way. The provider may settle it after its response: agy takes input while a tool runs. */
	get claiming(): boolean {
		return this.#claiming;
	}

	/**
	 * What the provider settled since the last call: steering it delivered (`accepted`), and steering taken from the
	 * queue but not delivered (`deferred`), which always comes after it.
	 */
	takeSettled(): SettledSteering {
		const settled = { accepted: this.#accepted, deferred: this.#deferred };
		this.#accepted = [];
		this.#deferred = [];
		return settled;
	}

	/** The run is over: a claim still on its way tells `settled` how it ended. */
	endWith(settled: (left: SettledSteering) => void): void {
		this.#ended = settled;
	}

	wait(signal: AbortSignal): Promise<void> {
		// Once input is deferred, later input must follow it at the boundary;
		// delivering it live would reorder the user's messages.
		if (!this.#hasDeferred) return this.#queue.wait(signal);
		if (signal.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => resolve(), { once: true });
		return promise;
	}

	contextLost(): void {
		this.#queue.contextLost();
	}

	async claim(signal: AbortSignal): Promise<LiveSteerClaim | undefined> {
		if (this.#hasDeferred || signal.aborted) return undefined;
		this.#claiming = true;
		let messages: AgentMessage[];
		try {
			messages = await this.#queue.take(signal);
		} catch (error) {
			this.#claiming = false;
			// The queue restores what it could not hand over.
			logger.debug("Live steering dequeue failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
		if (messages.length === 0) {
			this.#claiming = false;
			return undefined;
		}
		let providerMessages: (UserMessage | DeveloperMessage)[] | undefined;
		try {
			providerMessages = await this.#queue.toProvider(messages, signal);
		} catch (error) {
			logger.debug("Live steering conversion failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		const defer = (): void => {
			this.#claiming = false;
			this.#hasDeferred = true;
			this.#deferred.push(...messages);
			this.#ended?.(this.takeSettled());
		};
		if (!providerMessages) {
			defer();
			return undefined;
		}
		let settled = false;
		return {
			messages: providerMessages,
			accept: () => {
				if (settled) return;
				settled = true;
				this.#claiming = false;
				this.#accepted.push(...messages);
				this.#ended?.(this.takeSettled());
			},
			reject: () => {
				if (settled) return;
				settled = true;
				defer();
			},
		};
	}
}
