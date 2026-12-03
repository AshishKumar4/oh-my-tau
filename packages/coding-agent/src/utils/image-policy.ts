/**
 * Which images a provider request may carry. One policy for every route: the
 * live turn, side requests, and how a snapcompact archive is read.
 */
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { Settings } from "../config/settings";
import { cfgImagesBlockImages } from "../modes/settings";
import { replaceLlmImagesWithText } from "../session/messages";

/**
 * Whether a request to `model` carries images: the user has not disabled them
 * (`images.blockImages`) and `model`'s wire sends them.
 */
export function requestCarriesImages(settings: Settings, model: Model): boolean {
	return !cfgImagesBlockImages.get(settings) && sendsImageInputOnWire(model);
}

/**
 * `messages` with the image blocks a request must not carry replaced by a note:
 * all of them when the user disabled images, otherwise those `model`'s wire
 * does not send. Without `model` (a side request whose own transport decides
 * what its target accepts) only the user's opt-out applies.
 */
export function applyImagePolicy(messages: Message[], settings: Settings, model?: Model): Message[] {
	if (cfgImagesBlockImages.get(settings)) return replaceLlmImagesWithText(messages, "Image reading is disabled.");
	if (model && !sendsImageInputOnWire(model)) {
		return replaceLlmImagesWithText(messages, "[image omitted: the active model does not support image input]");
	}
	return messages;
}
