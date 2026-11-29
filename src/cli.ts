import { mkdirSync } from "node:fs";
import { rotateToken } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { type JobRow, openDb } from "./db.ts";
import { describeSecrets, removeSecret, setSecret } from "./secrets.ts";

const usage = `usage:
  keygate secret set|rotate <name>   (value read from stdin)
  keygate secret rm <name>
  keygate secret list
  keygate token rotate               (prints the new token once)
  keygate jobs list
  keygate jobs show <id>`;

async function readStdin(): Promise<string> {
	if (process.stdin.isTTY) process.stderr.write("Enter value, then Ctrl-D: ");
	const chunks: Buffer[] = [];
	for await (const c of process.stdin) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString("utf8").trim();
}

function fail(message: string): never {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

const row = (j: JobRow) =>
	`${j.id}  ${j.status.padEnd(9)}  ${new Date(j.created_at).toISOString()}  ${j.tool}${j.status_message ? `  (${j.status_message})` : ""}`;

async function main(argv: string[]): Promise<void> {
	const config = loadConfig();
	mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
	const [group, cmd, arg] = argv;

	if (group === "secret") {
		if ((cmd === "set" || cmd === "rotate") && arg) {
			const value = await readStdin();
			if (!value) fail("Empty value, nothing stored.");
			setSecret(config.stateDir, arg, value);
			console.log(`${arg}: stored (…${value.slice(-4)})`);
			return;
		}
		if (cmd === "rm" && arg) {
			console.log(
				removeSecret(config.stateDir, arg)
					? `${arg}: removed`
					: `${arg}: not set`,
			);
			return;
		}
		if (cmd === "list") {
			for (const s of describeSecrets(config.stateDir))
				console.log(`${s.name}  set  …${s.last4}  ${s.updatedAt}`);
			return;
		}
	}
	if (group === "token" && cmd === "rotate") {
		console.log(rotateToken(config.stateDir));
		return;
	}
	if (group === "jobs") {
		const db = openDb(config.stateDir);
		if (cmd === "list") {
			const rows = db
				.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 50")
				.all() as unknown as JobRow[];
			for (const j of rows) console.log(row(j));
			return;
		}
		if (cmd === "show" && arg) {
			const j = db.prepare("SELECT * FROM jobs WHERE id = ?").get(arg) as
				| JobRow
				| undefined;
			if (!j) fail(`Job not found: ${arg}`);
			console.log(
				JSON.stringify(
					{
						...j,
						input_json: JSON.parse(j.input_json),
						result_json: j.result_json && JSON.parse(j.result_json),
					},
					null,
					2,
				),
			);
			return;
		}
	}
	fail(usage);
}

await main(process.argv.slice(2));
