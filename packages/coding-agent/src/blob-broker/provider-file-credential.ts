import type { AuthStorage, Model, ResolvedApiKey } from "@oh-my-pi/pi-ai";
import type { AuthApiKeyOptions } from "@oh-my-pi/pi-ai/auth-storage";

/**
 * Resolve the current account credential for a model without retaining it, with the request
 * scope its requests carry (an Anthropic key's workspace).
 */
export type ProviderFileCredentialResolver = (model: Model) => Promise<ResolvedApiKey | undefined>;

/** OAuth scope a provider's Files API needs of a subscription grant. */
const FILE_UPLOAD_SCOPES: Partial<Record<string, string>> = { anthropic: "user:file_upload" };

/**
 * The model's request credential when it may upload provider files. A stored
 * OAuth login whose recorded grant lacks the provider's file scope (Anthropic's
 * 1-year login has no `user:file_upload`) yields none, so its images take the
 * other backends without a doomed upload. Unrecorded scopes count as granted.
 */
export async function resolveProviderFileCredential(
	registry: {
		authStorage: AuthStorage;
		getApiKeyWithCredentialForProvider(
			provider: string,
			sessionId?: string,
			options?: AuthApiKeyOptions,
		): Promise<ResolvedApiKey | undefined>;
	},
	model: Model,
	sessionId?: string,
): Promise<ResolvedApiKey | undefined> {
	const resolved = await registry.getApiKeyWithCredentialForProvider(model.provider, sessionId, {
		baseUrl: model.baseUrl,
		modelId: model.id,
	});
	const scope = FILE_UPLOAD_SCOPES[model.provider];
	if (!resolved?.apiKey || !scope) return resolved;
	for (const { credential } of registry.authStorage.credentials.list(model.provider)) {
		if (credential.type !== "oauth" || credential.access !== resolved.apiKey) continue;
		return credential.scope === undefined || credential.scope.split(" ").includes(scope) ? resolved : undefined;
	}
	return resolved;
}
