/**
 * The process behind `omp remote serve`: the gateway for paired phones, and a private socket for the other
 * `omp remote` commands. One line of JSON each way per message.
 *
 *   {op:"devices"}      → {devices}
 *   {op:"remove", id}   → {removed}
 *   {op:"pair"}         → {offer}, then {phone:{name, code}} answered by {confirm}, then {paired: device | null}
 */
import * as os from "node:os";
import * as path from "node:path";
import { useUserEnvironment } from "@oh-my-pi/agents/environment";
import { type IpcConnection, IpcConnection as Ipc, ipcEndpoint, IpcServer } from "@oh-my-pi/pi-natives";
import { getBaseConfigRoot, isRecord, logger, postmortem } from "@oh-my-pi/pi-utils";
import { leaveDaemonAsIs } from "../daemon/client";
import { Gateway, type PairingOffer } from "./gateway";
import { Hub } from "./hub";
import { DeviceStore, loadIdentity, type RemoteDevice } from "./identity";
import { recentWork } from "./pc";
import { serviceUpdates } from "../update/auto";

/** The systemd unit `omp remote install` writes, so that the service starts with the computer. */
export const REMOTE_UNIT = "omp-remote.service";

export function remoteUnitFile(): string {
	return path.join(os.homedir(), ".config", "systemd", "user", REMOTE_UNIT);
}

/** Fixed, so the private network can allow this port and no other. */
export const REMOTE_PORT = 47_821;
const LISTEN = { framing: "lines", maxFrameBytes: 64 * 1024 } as const;

export type DeviceStatus = RemoteDevice & { connected: boolean };

export interface PairOffer extends PairingOffer {
	fingerprint: string;
	port: number;
}

/** The private socket of the service whose configuration is in `root`, that of this user by default. */
function controlEndpoint(root = getBaseConfigRoot()): string {
	return ipcEndpoint(path.join(root, "run"), "remote");
}

/** The link of a pairing offer that a phone takes, as `omp remote pair` shows it in a QR code. */
export function pairLink(host: string, offer: PairOffer): string {
	const query = new URLSearchParams({ host, port: String(offer.port), fp: offer.fingerprint, secret: offer.secret });
	return `omp-remote://pair?${query}`;
}

/**
 * Starts serving, for as long as the process runs: a stop signal or a hangup closes the phones' connections first,
 * and the windows their views sized get their size back, before it ends.
 */
export async function serveRemote(port = REMOTE_PORT): Promise<void> {
	leaveDaemonAsIs();
	// systemd and launchd start this with a bare PATH: the agents' programs are where the user's terminal finds them.
	useUserEnvironment();
	const identity = await loadIdentity();
	const devices = new DeviceStore();
	const hub = new Hub();
	const gateway = new Gateway(identity, devices, hub);

	const onRequest = async (connection: IpcConnection, request: Record<string, unknown>): Promise<void> => {
		const reply = (frame: object) => connection.send(JSON.stringify(frame));
		if (request.op === "devices") {
			const connected = gateway.connected();
			const list = (await devices.list()).map(device => ({ ...device, connected: connected.has(device.id) }));
			reply({ devices: list });
		} else if (request.op === "remove" && typeof request.id === "string") {
			reply({ removed: await gateway.removeDevice(request.id) });
		}
	};

	const control = await IpcServer.listen(controlEndpoint(), LISTEN, connection => {
		let answer: ((confirmed: boolean) => void) | undefined;
		let cancel: (() => void) | undefined;
		connection.start(
			line => {
				const request: unknown = JSON.parse(line);
				if (!isRecord(request)) return;
				if (request.op === "pair") {
					const pairing = gateway.pair((name, code) => {
						const { promise, resolve } = Promise.withResolvers<boolean>();
						answer = resolve;
						connection.send(JSON.stringify({ phone: { name, code } }));
						return promise;
					});
					cancel = pairing.cancel;
					const offer: PairOffer = {
						...pairing.offer,
						fingerprint: identity.fingerprint,
						port: gateway.port ?? port,
					};
					connection.send(JSON.stringify({ offer }));
					void pairing.paired.then(device => connection.send(JSON.stringify({ paired: device ?? null })));
				} else if (typeof request.confirm === "boolean") answer?.(request.confirm);
				else onRequest(connection, request).catch(error => logger.warn("omp remote", { error: String(error) }));
			},
			() => {
				// The command was closed: nobody is there to confirm a phone.
				answer?.(false);
				cancel?.();
			},
		);
	});

	try {
		gateway.start(port);
	} catch (error) {
		await control.close();
		throw error;
	}
	hub.start();
	// Looks through the agents' folders once now: what it finds is remembered, and the first list waits for none of it.
	recentWork().catch(error => logger.warn("omp remote: recent work", { error: String(error) }));
	postmortem.exitCleanlyOnStopSignals();
	// An installed release changes over to a newer one while no phone is connected, and looks for one once a day.
	const stopUpdates = serviceUpdates(() => gateway.connected().size === 0, remoteUnitFile());
	postmortem.register("remote-serve", async () => {
		stopUpdates();
		await gateway.stop();
		hub.stop();
		await control.close();
	});
}

/** Talk to the running service, of the configuration in `root` (this user's by default); rejects when none runs. */
export async function connectService(
	onFrame: (frame: Record<string, unknown>) => void,
	onClose: () => void,
	root?: string,
): Promise<IpcConnection> {
	const connection = await Ipc.connect(controlEndpoint(root), { ...LISTEN, timeoutMs: 3_000 });
	connection.start(line => {
		const frame: unknown = JSON.parse(line);
		if (isRecord(frame)) onFrame(frame);
	}, onClose);
	return connection;
}

export async function askService(request: object): Promise<Record<string, unknown>> {
	const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
	const connection = await connectService(resolve, () => reject(new Error("omp remote stopped")));
	connection.send(JSON.stringify(request));
	return promise.finally(() => connection.destroy());
}
