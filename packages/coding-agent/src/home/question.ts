/** A session's question that one key can answer. One that asks for more is answered in the session itself. */
import type { HubSession } from "../remote/hub";
import type { FormBlock, FormSpan } from "../tools/html-form/parse";

export interface QuickOption {
	label: string;
	detail?: string;
	/** What the session is sent for it. */
	response: { id: string } & ({ value: string } | { data: Record<string, unknown> });
}

export interface Question {
	title: string;
	/** What stands above the options. */
	context: string[];
	/** Empty for a question that needs more than one choice. */
	options: QuickOption[];
}

/** Options that one digit can name. */
const MAX_OPTIONS = 9;

const plain = (spans: readonly FormSpan[]): string =>
	spans
		.map(span => span.text)
		.join("")
		.trim();

function blockText(block: FormBlock): string[] {
	if (block.kind === "text") return [plain(block.spans)];
	if (block.kind === "list")
		return block.items.map((item, at) => `${block.ordered ? `${at + 1}.` : "•"} ${plain(item)}`);
	if (block.kind === "pre") return block.text.split("\n");
	return [];
}

/** `Tea: a green one` is the choice and what it means. */
function split(value: string, label: string): Pick<QuickOption, "label" | "detail"> {
	const rest = label.startsWith(value) ? label.slice(value.length).trimStart() : "";
	return /^[:—–-]/.test(rest) ? { label: value, detail: rest.slice(1).trim() } : { label };
}

export function questionOf(session: HubSession): Question | undefined {
	const { dialog } = session;
	if (!dialog) return session.asks ? { title: session.asks, context: [], options: [] } : undefined;
	const { id } = dialog;
	if (dialog.method === "editor") return { title: dialog.title, context: [], options: [] };
	if (dialog.method === "select") {
		const options = dialog.options.map((label, at) => ({
			label,
			detail: dialog.optionDetails?.[at]?.description,
			response: { id, value: label },
		}));
		return { title: dialog.title, context: [], options: options.length <= MAX_OPTIONS ? options : [] };
	}
	const { sections, cards } = dialog.form;
	const blocks = sections.flatMap(section => section.blocks);
	const lines = sections.flatMap(section => [plain(section.title), ...section.blocks.flatMap(blockText)]);
	const [title = "It needs your answer", ...context] = lines.filter(Boolean);
	const fields = blocks.flatMap(block => (block.kind === "field" ? [block.field] : []));
	const [field] = fields;
	const isOneChoice = fields.length === 1 && cards.length === 0 && field?.kind === "choice" && !field.multi;
	const options = isOneChoice ? field.options.filter(option => !option.disabled) : [];
	return {
		title,
		context,
		options:
			field && options.length <= MAX_OPTIONS
				? options.map(({ value, label }) => ({
						...split(value, plain(label)),
						response: { id, data: { [field.name]: value } },
					}))
				: [],
	};
}
