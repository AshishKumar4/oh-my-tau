/**
 * What each agent of a registry projects to, kept as the registry reports changes: a ref is projected again only when
 * it changes, or every ref when what the projection reads besides the ref changed ({@link RegistryProjection.reset}).
 * A reader that would otherwise walk every agent the process ever had at each event (thousands, over a long session)
 * walks only what changed.
 */
import type { AgentRef, AgentRegistryApi } from "./agent-registry";

export class RegistryProjection<T> {
	readonly #registry: AgentRegistryApi;
	readonly #project: (ref: AgentRef) => T | undefined;
	readonly #changed: (before: T | undefined, after: T | undefined) => void;
	readonly #values = new Map<string, T>();
	#dirty = new Set<string>();
	#everything = true;
	readonly #unsubscribe: () => void;

	/**
	 * `project` tells what a ref adds (undefined: nothing); `changed` hears each projection that changed, the one
	 * before and the one after, so a reader keeps its sums without walking the rest.
	 */
	constructor(
		registry: AgentRegistryApi,
		project: (ref: AgentRef) => T | undefined,
		changed: (before: T | undefined, after: T | undefined) => void,
	) {
		this.#registry = registry;
		this.#project = project;
		this.#changed = changed;
		this.#unsubscribe = registry.onChange(event => this.#dirty.add(event.ref.id));
	}

	get registry(): AgentRegistryApi {
		return this.#registry;
	}

	/** Projects every ref again at the next {@link refresh}. */
	reset(): void {
		this.#everything = true;
	}

	/** Applies what changed since the last refresh. */
	refresh(): void {
		if (this.#everything) {
			this.#everything = false;
			this.#dirty.clear();
			for (const value of this.#values.values()) this.#changed(value, undefined);
			this.#values.clear();
			for (const ref of this.#registry.list()) this.#set(ref.id, this.#project(ref));
			return;
		}
		if (this.#dirty.size === 0) return;
		const dirty = this.#dirty;
		this.#dirty = new Set();
		for (const id of dirty) {
			const ref = this.#registry.get(id);
			this.#set(id, ref && this.#project(ref));
		}
	}

	/** The projections, in the order their refs were first projected. */
	values(): IterableIterator<T> {
		return this.#values.values();
	}

	dispose(): void {
		this.#unsubscribe();
		this.#values.clear();
		this.#dirty.clear();
	}

	#set(id: string, value: T | undefined): void {
		const before = this.#values.get(id);
		if (value === undefined) this.#values.delete(id);
		else this.#values.set(id, value);
		if (before !== undefined || value !== undefined) this.#changed(before, value);
	}
}
