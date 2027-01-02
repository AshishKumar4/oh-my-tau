/**
 * The agent's questions and permissions as the forms omp's apps already show: a question is an HTML form of one field
 * for each question, a permission a choice of allow, allow always and deny.
 */
import type { HtmlFormData } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import type { Question } from "../agent";
import type { PermissionAsk } from "./session";

export const ALLOW = "Allow";
export const ALLOW_ALWAYS = "Allow for this session";
export const DENY = "Deny";
export const CARRY_OUT = "Carry out the plan";
export const REVISE = "Keep planning";

/** The field beside a question's options where the user writes their own answer. */
const OTHER = ".other";

const esc = (text: string): string =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The form of `questions`, asked by `agentName`. */
export function questionForm(agentName: string, questions: readonly Question[]): string {
	const parts = ["<form>", `<p><strong>${esc(agentName)}</strong> asks:</p>`];
	for (const question of questions) {
		const name = esc(question.id);
		if (question.header) parts.push(`<p><strong>${esc(question.header)}</strong></p>`);
		if (question.options.length > 0) {
			const rows = question.options.map(
				option =>
					`<option value="${esc(option.label)}">${esc(option.description ? `${option.label}: ${option.description}` : option.label)}</option>`,
			);
			// A single choice starts empty: submitting untouched must never choose for the user.
			const control = question.multiple
				? `<select name="${name}" multiple>${rows.join("")}</select>`
				: `<select name="${name}"><option value="" selected>—</option>${rows.join("")}</select>`;
			parts.push(`<label>${esc(question.question)} ${control}</label>`);
			if (question.other)
				parts.push(`<label>Or in your own words <input name="${name}${OTHER}" type="text"></label>`);
		} else {
			const type = question.secret ? "password" : "text";
			parts.push(`<label>${esc(question.question)} <input name="${name}" type="${type}"></label>`);
		}
	}
	parts.push("</form>");
	return parts.join("\n");
}

/** The answers a submitted question form gives, by question id. */
export function questionAnswers(questions: readonly Question[], data: HtmlFormData): Record<string, string[]> {
	const answers: Record<string, string[]> = {};
	for (const question of questions) {
		const values = [data[question.id], data[`${question.id}${OTHER}`]].flatMap(value =>
			value === undefined ? [] : Array.isArray(value) ? value : [String(value)],
		);
		answers[question.id] = values.filter(value => value.trim() !== "");
	}
	return answers;
}

/** The title and the choices a permission is asked with. */
export function permissionChoice(agentName: string, ask: PermissionAsk): { title: string; options: string[] } {
	if (ask.action === "plan") {
		const plan = ask.plan ? `\n\n${ask.plan}` : "";
		return { title: `${agentName} has a plan and asks to carry it out.${plan}`, options: [CARRY_OUT, REVISE] };
	}
	const reason = ask.reason ? `\n${ask.reason}` : "";
	return {
		title: `${agentName} asks to ${verb(ask.action)}: ${ask.title}${reason}`,
		options: [ALLOW, ALLOW_ALWAYS, DENY],
	};
}

/** What a chosen option of {@link permissionChoice} answers. */
export function permissionAnswer(choice: string | undefined): "allow" | "always" | "deny" | undefined {
	switch (choice) {
		case ALLOW:
		case CARRY_OUT:
			return "allow";
		case ALLOW_ALWAYS:
			return "always";
		case DENY:
		case REVISE:
			return "deny";
		default:
			return undefined;
	}
}

function verb(action: PermissionAsk["action"]): string {
	switch (action) {
		case "command":
			return "run";
		case "edit":
			return "change";
		case "fetch":
			return "open";
		default:
			return "do";
	}
}
