import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";

afterEach(() => {
	InternalUrlRouter.resetForTests();
});

describe("InternalUrlRouter.requireLocal diagnostics", () => {
	it("reports a missing artifact without returning other artifact IDs", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "router-require-local-"));
		try {
			await Promise.all(
				Array.from({ length: 100 }, (_, i) => Bun.write(path.join(artifactsDir, `${1000 + i}.bash.log`), "log\n")),
			);
			const context = {
				localProtocolOptions: { getArtifactsDir: () => artifactsDir, getSessionId: () => "s" },
			};
			const router = InternalUrlRouter.instance();
			await expect(router.requireLocal("artifact://9", "find", context)).rejects.toThrow(
				/^Cannot find artifact:\/\/9: Artifact 9 not found$/,
			);
			expect(await router.requireLocal("artifact://1000", "find", context)).toBe(
				path.join(artifactsDir, "1000.bash.log"),
			);
		} finally {
			await fs.rm(artifactsDir, { recursive: true, force: true });
		}
	});
});
