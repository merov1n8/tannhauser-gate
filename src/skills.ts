/**
 * Skills over MCP (io.modelcontextprotocol/skills): step-by-step workflows in
 * <repo>/skills/<name>/SKILL.md, served as `keygate:<name>` and loaded by the
 * client only when needed. A skill is offered only if its provider is enabled.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	memorySkillFiles,
	SkillCatalog,
} from "@modelcontextprotocol/server/ext/skills";

/** Skill folder -> a tool that must be enabled for the skill to make sense. */
const REQUIRES: Record<string, string> = {
	"local-audio": "tts_speak",
	"video-render": "video_render",
	elevenlabs: "elevenlabs_text_to_speech",
	fal: "fal_run",
	meshy: "meshy_text_to_3d",
};

export async function loadSkillCatalog(
	repoDir: string,
	tools: string[],
): Promise<{ catalog: SkillCatalog; names: string[] } | undefined> {
	const root = join(repoDir, "skills");
	if (!existsSync(root)) return undefined;
	const enabled = new Set(tools);
	const files: Record<string, string> = {};
	const names: string[] = [];
	for (const name of readdirSync(root).sort()) {
		const file = join(root, name, "SKILL.md");
		const needs = REQUIRES[name];
		if (!existsSync(file) || (needs && !enabled.has(needs))) continue;
		files[`${name}/SKILL.md`] = readFileSync(file, "utf8");
		names.push(name);
	}
	if (!names.length) return undefined;
	// strict: a malformed SKILL.md fails loudly instead of being skipped silently.
	const catalog = await SkillCatalog.load(memorySkillFiles(files), {
		strict: true,
	});
	return { catalog, names };
}
