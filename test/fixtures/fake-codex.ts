/**
 * Stand-in for `codex exec ... review` in tests. Leading flags, before "exec":
 *   --mode=ok | quota-first | quota-always | other-error | slow
 *   --log=<file>   append the received argv as one JSON line
 * Failure messages are copied from codex 0.167.0 (curly apostrophe included).
 */
import { appendFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flag = (name: string) =>
	argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const mode = flag("mode") ?? "ok";
const log = flag("log");
const exec = argv.slice(argv.indexOf("exec"));
if (log) appendFileSync(log, `${JSON.stringify(exec)}\n`);
const value = (f: string) => exec[exec.indexOf(f) + 1];
const model = value("--model");
const out = value("--output-last-message");
const emit = (e: unknown) => process.stdout.write(`${JSON.stringify(e)}\n`);

emit({ type: "thread.started", thread_id: "t1" });
emit({ type: "error", message: "Reconnecting... 1/5" }); // a retry notice, not a failure

if (mode === "slow") {
	writeFileSync(`${out}.pid`, String(process.pid));
	setTimeout(() => process.exit(0), 60_000);
} else {
	finish();
}

function finish() {
	const quota =
		mode === "quota-always" || (mode === "quota-first" && model === "model-a");
	if (quota) {
		emit({
			type: "turn.failed",
			error: {
				message:
					"You’ve hit your usage limit. Upgrade to Pro or try again later.",
			},
		});
		process.exit(1);
	}
	if (mode === "other-error") {
		emit({
			type: "turn.failed",
			error: { message: "unexpected status 400 Bad Request: model_not_found" },
		});
		process.exit(1);
	}
	writeFileSync(out, `## Review by ${model}\n\nNo blocking issues.`);
	emit({ type: "turn.completed" });
	process.exit(0);
}
