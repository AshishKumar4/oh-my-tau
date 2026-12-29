/** `omp remote`: let a paired phone follow and control this PC's sessions. */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { formatAge, hasFsCode, isRecord } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { Settings } from "../config/settings";
import { type DeviceStatus, askService, connectService, type PairOffer, serveRemote } from "../remote/service";
import { cfgRemoteHost } from "../remote/settings";
import { serveStdio } from "../remote/stdio";
import { resolveRestartCmd } from "../subprocess/worker-client";
import { encodeQr, qrHalfBlocks } from "../ui/transcript/figures/qr";

const UNIT = "omp-remote.service";

class RemoteError extends Error {}

export async function runRemoteCommand(action: string, id: string | undefined): Promise<void> {
	try {
		if (action === "serve") await serve();
		else if (action === "stdio") await stdio();
		else if (action === "install") await install();
		else if (action === "uninstall") await uninstall();
		else if (action === "pair") await pair();
		else if (action === "remove") await remove(id);
		else await listDevices();
	} catch (error) {
		if (!(error instanceof RemoteError)) throw error;
		process.stderr.write(`${chalk.red(error.message)}\n`);
		process.exitCode = 1;
	}
}

async function serve(): Promise<void> {
	const stop = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
	await serveRemote(stop.signal).catch(error => {
		throw hasFsCode(error, "EADDRINUSE") ? new RemoteError("omp remote is already running.") : error;
	});
	// Reports still running must not hold the service open.
	process.exit(0);
}

async function stdio(): Promise<void> {
	await serveStdio();
	// The client is gone: nothing that still runs, as a report, holds the process open.
	process.exit(0);
}

function notRunning(): RemoteError {
	return new RemoteError("omp remote is not running. Start it with `omp remote install`.");
}

async function devices(): Promise<DeviceStatus[]> {
	const answer = await askService({ op: "devices" }).catch(() => {
		throw notRunning();
	});
	return answer.devices as DeviceStatus[];
}

async function listDevices(): Promise<void> {
	const list = await devices();
	if (list.length === 0) {
		process.stdout.write("Running. No phone is paired yet: use `omp remote pair`.\n");
		return;
	}
	for (const device of list) {
		const seen = device.connected
			? chalk.green("connected")
			: device.lastSeenAt
				? `last seen ${formatAge((Date.now() - device.lastSeenAt) / 1000)}`
				: "never connected";
		process.stdout.write(`${device.id.slice(0, 8)}  ${device.name}  ${seen}\n`);
	}
}

async function remove(id: string | undefined): Promise<void> {
	const matches = id ? (await devices()).filter(device => device.id.startsWith(id)) : [];
	const [device] = matches;
	if (!device || matches.length > 1)
		throw new RemoteError("Name one phone by its id: `omp remote devices` lists them.");
	await askService({ op: "remove", id: device.id });
	process.stdout.write(`Removed ${device.name}. It can no longer connect.\n`);
}

async function pair(): Promise<void> {
	const host = cfgRemoteHost.get(await Settings.loadReadOnly()).trim();
	if (!host)
		throw new RemoteError(
			"Set the address your phone reaches this PC at first: `omp config set remote.host <address>`.",
		);
	const finished = Promise.withResolvers<void>();
	let prompt: readline.Interface | undefined;
	const onFrame = async (frame: Record<string, unknown>): Promise<void> => {
		if (isRecord(frame.offer)) {
			process.stdout.write(`${qr(host, frame.offer as unknown as PairOffer)}\n\nScan this with the OMP app. `);
			process.stdout.write("It works once, for 2 minutes.\n");
		} else if (isRecord(frame.phone)) {
			const code = String(frame.phone.code);
			process.stdout.write(`\n${frame.phone.name} wants to pair.\n\n   ${chalk.bold(code.slice(0, 3))} `);
			process.stdout.write(`${chalk.bold(code.slice(3))}\n\n`);
			prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
			const answer = await prompt.question("Does the phone show the same code? [y/N] ");
			service.send(JSON.stringify({ confirm: /^y(es)?$/i.test(answer.trim()) }));
		} else if ("paired" in frame) {
			process.stdout.write(isRecord(frame.paired) ? `Paired ${frame.paired.name}.\n` : "No phone was paired.\n");
			finished.resolve();
		}
	};
	const service = await connectService(
		frame => void onFrame(frame),
		() => finished.resolve(),
	).catch(() => {
		throw notRunning();
	});
	service.send(JSON.stringify({ op: "pair" }));
	await finished.promise;
	service.destroy();
	prompt?.close();
}

function qr(host: string, offer: PairOffer): string {
	const query = new URLSearchParams({ host, port: String(offer.port), fp: offer.fingerprint, secret: offer.secret });
	const rows = qrHalfBlocks(encodeQr(`omp-remote://pair?${query}`), "dark");
	return rows.map(row => ` \x1b[47m\x1b[30m${row}\x1b[0m`).join("\n");
}

function unitFile(): string {
	return path.join(os.homedir(), ".config", "systemd", "user", UNIT);
}

async function systemctl(...args: string[]): Promise<void> {
	const child = Bun.spawn(["systemctl", "--user", ...args], { stdout: "ignore", stderr: "pipe" });
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (exitCode !== 0) throw new RemoteError(`systemctl ${args[0]} failed: ${stderr.trim()}`);
}

async function install(): Promise<void> {
	if (process.platform !== "linux")
		throw new RemoteError("`omp remote install` needs systemd. Elsewhere, keep `omp remote serve` running.");
	const command = [...resolveRestartCmd(), "remote", "serve"].map(arg => `"${arg.replace(/["\\%$]/g, "\\$&")}"`);
	const unit = `[Unit]
Description=OMP remote access for paired phones

[Service]
ExecStart=${command.join(" ")}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
	await fs.mkdir(path.dirname(unitFile()), { recursive: true });
	await fs.writeFile(unitFile(), unit);
	await systemctl("daemon-reload");
	await systemctl("enable", "--now", UNIT);
	await systemctl("restart", UNIT);
	process.stdout.write("Running, and it starts with this PC. Pair a phone with `omp remote pair`.\n");
}

async function uninstall(): Promise<void> {
	await systemctl("disable", "--now", UNIT);
	await fs.rm(unitFile(), { force: true });
	await systemctl("daemon-reload");
	process.stdout.write("Stopped and removed. Paired phones are kept for the next install.\n");
}
