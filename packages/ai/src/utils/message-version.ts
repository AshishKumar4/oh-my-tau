/**
 * The version an owner stamps on a message it rewrote in place (pruning, shaking, stripping images): every cache of
 * something derived from a message keys on the message's identity and this version, so one bump retires them all.
 * Symbol-keyed, so persistence and iteration never see it; object spread copies it onto derived clones, whose
 * caches start empty anyway.
 */
const kVersion = Symbol("omp.messageVersion");

/** The version of `message`: 0 until an owner first rewrites it in place. */
export function messageVersion(message: object): number {
	const version: unknown = Reflect.get(message, kVersion);
	return typeof version === "number" ? version : 0;
}

/** Record that `message` was rewritten in place. Owners call it through `invalidateMessageCache` (pi-agent-core). */
export function bumpMessageVersion(message: object): void {
	Reflect.set(message, kVersion, (messageVersion(message) + 1) | 0);
}

/** The message each copy was made from, for readers that keep what they were sent ({@link messageOrigin}). */
const origins = new WeakMap<object, object>();

/**
 * Record that `copy` stands for `source`, of which it is a converted or lazily read form: it is the same message, at
 * `source`'s version. A reader that recorded `source` then recognizes `copy` without reading either.
 */
export function setMessageOrigin(copy: object, source: object): void {
	origins.set(copy, messageOrigin(source));
}

/** The message `message` was made from ({@link setMessageOrigin}); itself when it is no copy. */
export function messageOrigin(message: object): object {
	return origins.get(message) ?? message;
}
