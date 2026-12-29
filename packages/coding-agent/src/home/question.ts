/** A session's question that one key can answer. One that asks for more is answered in the session itself. */
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import type { HubSession } from "../remote/hub";
import { cardQuestion, fieldContexts, fieldQuestions } from "../tools/html-form/data";
import { spansText } from "../tools/html-form/parse";

export interface QuickOption {
	label: string;
	detail?: string;
	/** What the session is sent for it. */
	response: { id: string } & ({ value: string } | { data: Record<string, unknown> });
}

export interface Question {
	/** Of the request that asks it; absent for one that only the terminal can answer. */
	id?: string;
	title: string;
	/** What stands above the options. */
	context: string[];
	/** Empty for a question that needs more than one choice. */
	options: QuickOption[];
}

/** Options that one digit can name. */
const MAX_OPTIONS = 9;

/** `Tea: a green one` is the choice and what it means. */
function split(value: string, label: string): Pick<QuickOption, "label" | "detail"> {
	const rest = label.startsWith(value) ? label.slice(value.length).trimStart() : "";
	return /^[:—–-]/.test(rest) ? { label: value, detail: rest.slice(1).trim() } : { label };
}

function read(session: HubSession): Question | undefined {
	const { dialog } = session;
	if (!dialog) return session.asks ? { title: session.asks, context: [], options: [] } : undefined;
	const { id } = dialog;
	if (dialog.method === "editor") return { id, title: dialog.title, context: [], options: [] };
	if (dialog.method === "select") {
		// Checkboxes ask again after each choice, until one says that it is enough.
		const isOneChoice = dialog.selectionMarker !== "checkbox";
		const options = dialog.options.map((label, at) => ({
			label,
			detail: dialog.optionDetails?.[at]?.description,
			response: { id, value: label },
		}));
		return { id, title: dialog.title, context: [], options: isOneChoice ? options : [] };
	}
	const { sections, cards } = dialog.form;
	const questions = [...fieldQuestions({ sections })];
	const [first] = questions;
	if (!first)
		return { id, title: cards[0] ? cardQuestion(cards[0]) : "It needs your answer", context: [], options: [] };
	const [field, title] = first;
	const isOneChoice = questions.length === 1 && cards.length === 0 && field.kind === "choice" && !field.multi;
	return {
		id,
		title,
		context: (fieldContexts({ sections }).get(field) ?? "").split("\n").filter(Boolean),
		options:
			isOneChoice && field.name
				? field.options
						.filter(option => !option.disabled)
						.map(({ value, label }) => ({
							...split(value, spansText(label).trim()),
							response: { id, data: { [field.name]: value } },
						}))
				: [],
	};
}

/** What `session` asks, as plain text. */
export function questionOf(session: HubSession): Question | undefined {
	const question = read(session);
	return (
		question && {
			...question,
			title: stripControl(question.title),
			context: question.context.map(line => stripControl(line)),
			options:
				question.options.length > MAX_OPTIONS
					? []
					: question.options.map(option => ({
							...option,
							label: stripControl(option.label),
							detail: option.detail && stripControl(option.detail),
						})),
		}
	);
}
