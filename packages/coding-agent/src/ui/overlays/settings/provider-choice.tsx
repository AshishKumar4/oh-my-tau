/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The editor of a provider-keyed choice record (`auth.poolOrder`): a provider list, each with its
 * choice (or the default), then the setting's options for the picked provider. Picking the default
 * removes the provider's entry. Each pick writes that provider's entry alone, so entries other
 * layers set stay where they are.
 */
import { type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { listKeyId } from "../../../config/keybindings/matchers";
import type { ProviderChoiceSettingDef, SettingsHost } from "../../../config/settings-defs";
import { bindingGlyph } from "../../styles/panels/common";
import type { ProviderLimitsEditor } from "./provider-limits";

/** Rows a list shows before it scrolls. */
const LIST_ROWS = 12;

interface Row {
	readonly value: string;
	readonly label: string;
	readonly detail: string;
}

/** The record's string entries, by provider. */
export function providerChoices(value: unknown): Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
	const out: Record<string, string> = {};
	for (const [provider, choice] of Object.entries(value)) if (typeof choice === "string") out[provider] = choice;
	return out;
}

export function createProviderChoiceEditor(
	settings: SettingsHost,
	def: ProviderChoiceSettingDef,
	providers: readonly string[],
	callbacks: { onChange(value: Record<string, string>): void; onClose(): void },
): ProviderLimitsEditor {
	const current = (): Record<string, string> => providerChoices(settings.get(def.path));
	const optionLabel = (value: string): string => def.options.find(option => option.value === value)?.label ?? value;
	const providerRows = (): Row[] => {
		const chosen = current();
		return [...new Set([...providers, ...Object.keys(chosen)])]
			.sort((a, b) => a.localeCompare(b))
			.map(id => ({
				value: id,
				label: id,
				detail: chosen[id] === undefined ? `${optionLabel(def.defaultOption)} (default)` : optionLabel(chosen[id]),
			}));
	};
	const optionRows = (): Row[] =>
		def.options.map(option => ({
			value: option.value,
			label: option.label,
			detail: option.value === def.defaultOption ? "default" : (option.description ?? ""),
		}));
	const list = signal(providerRows());
	const selected = signal(0);
	const provider = signal<string | null>(null);

	const pick = (id: string, choice: string): void => {
		settings.setEntry(def.path, id, choice === def.defaultOption ? undefined : choice);
		callbacks.onChange(current());
		provider.set(null);
		list.set(providerRows());
		selected.set(
			Math.max(
				0,
				list().findIndex(row => row.value === id),
			),
		);
	};

	const key = (event: KeyEvent): void => {
		const items = list();
		switch (listKeyId(event)) {
			case "escape":
				if (provider() === null) {
					callbacks.onClose();
					return;
				}
				provider.set(null);
				list.set(providerRows());
				selected.set(0);
				return;
			case "up":
				selected.set((selected() - 1 + items.length) % items.length);
				return;
			case "down":
				selected.set((selected() + 1) % items.length);
				return;
			case "enter":
			case "ctrl+j": {
				const row = items[selected()];
				if (!row) return;
				const editing = provider();
				if (editing !== null) {
					pick(editing, row.value);
					return;
				}
				provider.set(row.value);
				const options = optionRows();
				list.set(options);
				const chosen = current()[row.value] ?? def.defaultOption;
				selected.set(
					Math.max(
						0,
						options.findIndex(option => option.value === chosen),
					),
				);
				return;
			}
		}
	};

	const view = (
		<col role="omp.form.field" gap="sm">
			{() => {
				const editing = provider();
				return <text spans={[{ s: "strong", t: editing === null ? def.label : `${def.label}: ${editing}` }]} />;
			}}
			<text spans={[{ s: "muted", t: def.description }]} />
			<col role="omp.select">
				<list
					key="list"
					empty="No items"
					max={() => ({ lines: Math.min(list().length || 1, LIST_ROWS) })}
					selected={() => list()[selected()]?.value ?? null}
				>
					{() =>
						list().map(row => (
							<item key={row.value} label={[{ t: row.label }]} detail={[{ s: "muted", t: row.detail }]} />
						))
					}
				</list>
			</col>
			{() => (
				<text
					spans={[
						{
							s: "muted",
							t: `  ${bindingGlyph("tui.select.confirm", "enter")} to ${provider() === null ? "pick a provider" : "choose"} · ${bindingGlyph("tui.select.cancel", "escape")} to go back`,
						},
					]}
				/>
			)}
		</col>
	);
	return { view, key };
}
