import { afterEach, describe, expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";

const authStores: AuthStorage[] = [];

async function createAuthStorage(): Promise<AuthStorage> {
	const storage = await AuthStorage.create(":memory:");
	authStores.push(storage);
	return storage;
}

afterEach(() => {
	for (const storage of authStores.splice(0)) storage.close();
});

describe("indexModelsByRequestId (auth-gateway catalog)", () => {
	test("a pi-native provider override never runs the provider's own model discovery", async () => {
		using tempDir = TempDir.createSync("@omp-pi-native-discovery-");
		const modelsPath = tempDir.join("models.yml");
		await Bun.write(
			modelsPath,
			[
				"providers:",
				"  google:",
				"    baseUrl: http://127.0.0.1:18899",
				"    apiKey: gateway-token",
				"    transport: pi-native",
				"",
			].join("\n"),
		);
		const requests: string[] = [];
		const registry = new ModelRegistry(await createAuthStorage(), modelsPath, {
			fetch: async input => {
				requests.push(String(input));
				return new Response("{}", { status: 404 });
			},
		});

		await registry.refreshProvider("google", "online");

		// Requests go through the gateway's pi-native route (upstream lists the gateway's own
		// `/v1/pi/models`); a provider-shaped models listing would carry the gateway token to
		// an endpoint that is not the gateway's.
		expect(requests.every(url => url.startsWith("http://127.0.0.1:18899/v1/pi/"))).toBe(true);
		expect(registry.find("google", "gemini-2.5-flash")?.transport).toBe("pi-native");
	});
});
