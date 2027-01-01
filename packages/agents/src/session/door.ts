/**
 * The session's door: its socket, listening at once, before the session behind it is ready. A client that comes
 * meanwhile waits at it, and the session takes it in as it serves. Light on purpose: the session process opens it
 * before it loads anything of the session itself.
 */
import { type IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import type { ToldAgentSession } from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";

/** Where the session is found: its socket, and its state file, written whole at each change and gone when it ends. */
export interface SessionPlace {
	readonly endpoint: string;
	tell(state: ToldAgentSession): Promise<void>;
	forget(): Promise<void>;
}

export class Door {
	#server: IpcServer | undefined;
	readonly #waiting: IpcConnection[] = [];
	#serve: ((connection: IpcConnection) => void) | undefined;
	#closed = false;

	/** Listens at `place`'s socket now. */
	static async open(place: Pick<SessionPlace, "endpoint">): Promise<Door> {
		const door = new Door();
		door.#server = await IpcServer.listen(place.endpoint, { framing: "raw" }, connection =>
			door.#arrived(connection),
		);
		return door;
	}

	#arrived(connection: IpcConnection): void {
		if (this.#closed) return connection.destroy();
		if (this.#serve) this.#serve(connection);
		else this.#waiting.push(connection);
	}

	/** The session serves from now on: whoever waits is taken in first. */
	serve(serve: (connection: IpcConnection) => void): void {
		this.#serve = serve;
		for (const connection of this.#waiting.splice(0)) serve(connection);
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const connection of this.#waiting.splice(0)) connection.destroy();
		await this.#server?.close();
	}
}
