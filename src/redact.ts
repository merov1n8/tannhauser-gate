const REDACTED = "[REDACTED]";

// Common key shapes: OpenAI/ElevenLabs (sk-, sk_), Meshy (msy_), bearer headers,
// and values labelled as keys, tokens, secrets or passwords.
const PATTERNS: RegExp[] = [
	/\bsk[-_][A-Za-z0-9_-]{16,}/g,
	/\bmsy_[A-Za-z0-9_-]{8,}/g,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
	/\b(api[_-]?key|token|secret|password)(["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi,
];

/** Redacts known secret values and common key patterns from a string. */
export function redactText(text: string, known: readonly string[]): string {
	let out = text;
	for (const value of known) {
		if (value.length >= 4) out = out.split(value).join(REDACTED);
	}
	for (const re of PATTERNS) {
		// Only the labelled pattern has capture groups; keep its label and separator.
		out = out.replace(re, (...m: unknown[]) =>
			typeof m[1] === "string" && typeof m[2] === "string"
				? `${m[1]}${m[2]}${REDACTED}`
				: REDACTED,
		);
	}
	return out;
}

/** Deep-redacts every string inside a JSON-compatible value. */
export function redact<T>(value: T, known: readonly string[]): T {
	if (typeof value === "string") return redactText(value, known) as T;
	if (Array.isArray(value)) return value.map((v) => redact(v, known)) as T;
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [k, redact(v, known)]),
		) as T;
	}
	return value;
}
