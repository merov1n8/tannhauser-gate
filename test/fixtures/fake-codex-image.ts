/** Stand-in for `codex exec` with the image tool: saves a PNG where codex 0.167.0 does. */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const log = argv.find((a) => a.startsWith("--log="))?.slice(6);
if (log) appendFileSync(log, `${JSON.stringify(argv)}\n`);
const thread = "019d-thread-1";
process.stdout.write(
	`${JSON.stringify({ type: "thread.started", thread_id: thread })}\n`,
);
if (argv.some((a) => a.includes("NOIMAGE"))) {
	process.stdout.write(
		`${JSON.stringify({ type: "turn.failed", error: { message: "image generation is not available on this plan" } })}\n`,
	);
	process.exit(1);
}
const dir = join(process.env.CODEX_HOME as string, "generated_images", thread);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "call_1.png"), "PNGDATA");
process.stdout.write(`${JSON.stringify({ type: "turn.completed" })}\n`);
