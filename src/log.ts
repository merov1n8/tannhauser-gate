import { redactText } from "./redact.ts";

let known: () => string[] = () => [];

/** Called once at daemon start so every log line is redacted. */
export function setLogSecrets(fn: () => string[]): void {
	known = fn;
}

export function log(level: "info" | "warn" | "error", message: string): void {
	process.stderr.write(
		`${new Date().toISOString()} ${level} ${redactText(message, known())}\n`,
	);
}
