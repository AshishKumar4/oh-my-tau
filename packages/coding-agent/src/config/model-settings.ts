/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register, effect, operatorValue, type ScopeLike, type SettingValueOf } from "./registry";
import { parseCredentialPoolOrders } from "@oh-my-pi/pi-ai/auth-broker/discover";
import {
	type AuthAccountPolicies,
	type CredentialPoolOrder,
	type CredentialPoolOrders,
	DEFAULT_CREDENTIAL_POOL_ORDER,
} from "@oh-my-pi/pi-ai/auth-storage";
import { setDisabledProviders, setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { authProviders, providerDisabledReason } from "@oh-my-pi/pi-catalog/compat/auth";
import type { cfgDefaultThinkingLevel } from "../session/settings";

/** Display metadata for one model tag. */
export interface ModelTagDef {
	name: string;
	color?: string;
	/** If true, the role is functional but not shown in the model selector UI. */
	hidden?: boolean;
}

/** Model tags keyed by tag id (`modelTags`). */
export type ModelTagsSettings = Record<string, ModelTagDef>;

/**
 * One saved model preset (`modelPresets.<name>`): the role assignments and default thinking level
 * captured by `/modelpreset save` or the model hub, re-applied as a whole by `/modelpreset switch`.
 */
export interface ModelPreset {
	modelRoles: Record<string, string>;
	/** `defaultThinkingLevel` at save time; absent in hand-written presets that leave it alone. */
	defaultThinkingLevel?: SettingValueOf<typeof cfgDefaultThinkingLevel>;
}

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_STRING_RECORD: Record<string, string> = {};
const DEFAULT_CYCLE_ORDER: string[] = ["smol", "default", "slow"];
const EMPTY_MODEL_TAGS_RECORD: ModelTagsSettings = {};
const EMPTY_MODEL_PRESETS_RECORD: Record<string, ModelPreset> = {};
const EMPTY_AUTH_ACCOUNT_POLICIES: AuthAccountPolicies = [];
const EMPTY_CREDENTIAL_POOL_ORDERS: CredentialPoolOrders = {};

// Auth broker — credentials proxied through a remote `omp auth-broker serve`
// host. Hidden from the UI; populate via env vars or hand-edited config.yml. Env takes
// precedence so per-machine overrides remain trivial. The connection itself is resolved by
// `@oh-my-pi/pi-ai/auth-broker/discover` from env + global config.yml only (project layers
// never redirect credentials); these definitions own validation, CLI, and `cfg://` display.
export const cfgAuthBrokerUrl = register({
	id: "auth.broker.url",
	type: "string",
	default: undefined,
	env: "OMP_AUTH_BROKER_URL",
});

export const cfgAuthBrokerToken = register({
	id: "auth.broker.token",
	type: "string",
	default: undefined,
	env: "OMP_AUTH_BROKER_TOKEN",
	credential: true,
});

/**
 * Force sealing new credentials in this machine's agent.db under a master key kept in the OS
 * credential vault on or off. Unset, a store keeps its mode: encrypted stays encrypted, plaintext
 * stays plaintext, and a fresh store encrypts when the vault answers without prompting (never on
 * headless hosts). Like the broker connection, read by `@oh-my-pi/pi-ai/auth-broker/discover` from
 * env + global config.yml only; this definition owns validation, CLI, and `cfg://` display.
 */
export const cfgAuthEncrypt = register({
	id: "auth.encrypt",
	type: "boolean",
	default: undefined,
	env: "OMP_AUTH_ENCRYPT",
});

export const cfgAuthAccountPolicies = register({
	id: "auth.accountPolicies",
	type: "array",
	default: EMPTY_AUTH_ACCOUNT_POLICIES,
});

/** Providers the auth rules pause (`disabled "<reason>"`) as of startup, offered as opt-back-in choices. */
const PAUSED_PROVIDER_CHOICES = authProviders().flatMap(provider => {
	const reason = providerDisabledReason(provider.id);
	return reason === undefined ? [] : [{ value: provider.id, label: provider.name, description: reason }];
});

/**
 * Paused providers the user turns back on, accepting the risk their pause reason names. Read
 * through {@link cfgOperatorUnpausedProviders}: a project layer never turns a paused provider on.
 */
export const cfgAuthUnpausedProviders = register({
	id: "auth.unpausedProviders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Unpaused Providers",
		description:
			"Turn providers we paused back on: login, token refresh and stored credentials work again. Each pause names the account risk you accept. Project settings cannot set this",
		options: PAUSED_PROVIDER_CHOICES,
		// The editor writes the global layer; hide it while a project layer supplies a (disregarded) list.
		condition: "unpausedProvidersNotProject",
	},
});

/** `auth.unpausedProviders` from operator layers only; the value the process applies. */
export const cfgOperatorUnpausedProviders = operatorValue(cfgAuthUnpausedProviders);
effect(cfgOperatorUnpausedProviders, setUnpausedProviders);

export const cfgUsageRefreshInterval = register({
	id: "usage.refreshInterval",
	type: "enum",
	values: ["30s", "1m", "5m", "off"] as const,
	default: "5m",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Usage Refresh",
		description:
			"How often omp polls provider usage endpoints for the status-line quota and account ranking. Off: no background polls; usage comes from response headers, /usage and resets. An auth broker polls on its own schedule",
		options: [
			{ value: "30s", label: "30 seconds" },
			{ value: "1m", label: "1 minute" },
			{ value: "5m", label: "5 minutes" },
			{ value: "off", label: "Off", description: "Never poll usage endpoints in the background" },
		],
	},
});

const USAGE_REFRESH_INTERVAL_MS = { "30s": 30_000, "1m": 60_000, "5m": 300_000, off: null } as const;

/** `usage.refreshInterval` in milliseconds; `null` when polling is off. */
export function usageRefreshIntervalMs(settings: ScopeLike): number | null {
	return USAGE_REFRESH_INTERVAL_MS[cfgUsageRefreshInterval.get(settings)];
}

/** How each pool order reads in `/settings`; keyed by every order so a new one cannot go unlabelled. */
const CREDENTIAL_POOL_ORDER_LABELS: Record<CredentialPoolOrder, { label: string; description: string }> = {
	"subscription-first": {
		label: "Subscriptions first",
		description: "Subscriptions until all are exhausted, then API keys",
	},
	"api-keys-first": {
		label: "API keys first",
		description: "API keys until all are exhausted, then subscriptions",
	},
};

/**
 * Per-provider order of stored credential pools: OAuth subscription accounts and
 * pooled API keys (`/login` or `omp auth keys add`). The default serves subscriptions
 * first and falls back to keys once every subscription is exhausted; `api-keys-first`
 * reverses it.
 */
export const cfgAuthPoolOrder = register({
	id: "auth.poolOrder",
	type: "record",
	default: EMPTY_CREDENTIAL_POOL_ORDERS,
	validate: parseCredentialPoolOrders,
	normalize: parseCredentialPoolOrders,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Credential Pool Order",
		description:
			"Per provider, whether subscription accounts or pooled API keys serve first. The other pool takes over once every credential in the first is exhausted.",
		options: Object.entries(CREDENTIAL_POOL_ORDER_LABELS).map(([value, { label, description }]) => ({
			value,
			label,
			description,
		})),
		defaultOption: DEFAULT_CREDENTIAL_POOL_ORDER,
	},
});

export const cfgEnabledModels = register({
	id: "enabledModels",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	pathScoped: { valuesKey: "models" },
});

export const cfgDisabledProviders = register({
	id: "disabledProviders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	pathScoped: { valuesKey: "providers" },
});
// The process-wide pause a local runtime (agy) checks before it starts or prompts.
effect(cfgDisabledProviders, setDisabledProviders);

export const cfgModelRoleStorage = register({
	id: "modelRoleStorage",
	type: "enum",
	values: ["global", "project"] as const,
	default: "global",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Model Role Storage",
		description: "Where model selector role assignments are saved",
		options: [
			{
				value: "global",
				label: "Global",
				description: "Save role models in the active profile config (current behavior)",
			},
			{
				value: "project",
				label: "Per-project",
				description: "Save project role models in .omp/config.yml; missing project roles use global defaults",
			},
		],
	},
});

export const cfgModelRoles = register({ id: "modelRoles", type: "record", default: EMPTY_STRING_RECORD });

/** Total provider budget for one native judge candidate, including setup and retries. */
export const cfgJudgmentAttemptTimeoutMs = register({
	id: "judgment.attemptTimeoutMs",
	type: "number",
	default: 3_000,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
			throw new Error("judgment.attemptTimeoutMs must be a positive safe integer");
		}
	},
});

/** Named model presets; no settings-panel UI — managed by `/modelpreset` and the model hub. */
export const cfgModelPresets = register({
	id: "modelPresets",
	type: "record",
	default: EMPTY_MODEL_PRESETS_RECORD,
});

export const cfgModelTags = register({ id: "modelTags", type: "record", default: EMPTY_MODEL_TAGS_RECORD });

export const cfgModelProviderOrder = register({ id: "modelProviderOrder", type: "array", default: EMPTY_STRING_ARRAY });

export const cfgCycleOrder = register({ id: "cycleOrder", type: "array", default: DEFAULT_CYCLE_ORDER });
