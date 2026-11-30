/**
 * The MCP server instructions: a short map of the gateway that Claude Code
 * loads at the start of every session (limit 4,096 characters). Tool schemas
 * stay deferred; this tells the model which tool to fetch for which job, so
 * it does not have to explore them one by one. Built from the enabled tools.
 */
export const INSTRUCTIONS_LIMIT = 4096;

interface Line {
	/** Shown when any of these tools is enabled. */
	tools: string[];
	text: string;
}

const WHICH: Line[] = [
	{
		tools: ["tts_speak", "tts_read"],
		text: "Speech, local and free: tts_speak (short items, e.g. narration beats; one WAV each) or tts_read (any long text into one mp3/wav). Engines: qwen3 for English (default for en), higgs for Hungarian and others. Higgs results carry an attribution line that must appear with published content.",
	},
	{
		tools: ["voices_list"],
		text: "Cloned voices: voices_list, then pass voice=<name>; tempo and temperature defaults are saved per voice.",
	},
	{
		tools: ["transcribe"],
		text: "Transcript with word timestamps (check narration, cut video by text): transcribe.",
	},
	{
		tools: ["elevenlabs_text_to_speech"],
		text: "Cloud speech, sound effects, music (paid): elevenlabs_text_to_speech, elevenlabs_text_to_sound_effects, elevenlabs_compose_music; voices via elevenlabs_search_voices.",
	},
	{
		tools: ["video_render"],
		text: "Video from HyperFrames HTML scenes, local: video_lint, then video_render.",
	},
	{
		tools: ["openai_image"],
		text: "Images: openai_image (ChatGPT plan, counts toward its limits; edits up to 5 input images).",
	},
	{
		tools: ["fal_run"],
		text: "Paid image and video models: fal_model_info <model> for its inputs, then fal_run; outputs are downloaded to local paths.",
	},
	{
		tools: ["meshy_text_to_3d"],
		text: "3D (paid): meshy_text_to_3d / meshy_image_to_3d return a Meshy task id; follow with meshy_get_task_status, then meshy_download_model with save_to.",
	},
	{ tools: ["ollama_generate"], text: "Local LLM text: ollama_generate." },
	{
		tools: ["openai_review"],
		text: "Code review of a git repo (read-only, always a background job): openai_review.",
	},
	{
		tools: ["youtube_upload"],
		text: "YouTube: youtube_upload, private by default; declare contains_synthetic_media; public only if the gateway allows it.",
	},
	{
		tools: [
			"ga4_report",
			"search_console_query",
			"admob_report",
			"google_ads_query",
		],
		text: "Read-only Google reports by project name: ga4_report, search_console_query, admob_report, google_ads_query.",
	},
];

export function buildInstructions(
	tools: string[],
	roots: string[],
	skills: string[],
): string {
	const has = new Set(tools);
	const lines = [
		"keygate is a local gateway: it holds the API keys and runs generation, review and reporting tools. Results are local file paths and metadata, never inline file bytes and never secrets.",
		"",
		"Rules:",
		`- Every input and output path must sit under an allowed root: ${roots.length ? roots.join(", ") : "(none configured: file tools will refuse paths)"}. output_dir is created if missing. Existing files are never overwritten: choose a new file_name.`,
		"- Long calls come back as a task (Claude Code tracks it) or as a job_id: then call job_status with wait_seconds up to 30 until done; job_cancel stops it.",
		"- Paid tools cost money per call: prefer the local tool when it can do the job.",
		"",
		"Which tool:",
		...WHICH.filter((l) => l.tools.some((t) => has.has(t))).map(
			(l) => `- ${l.text}`,
		),
	];
	if (skills.length) {
		lines.push(
			"",
			`Step-by-step workflows are available as skills: ${skills.map((s) => `keygate:${s}`).join(", ")}. Load one before a multi-step job in that area.`,
		);
	}
	const text = lines.join("\n");
	return text.length <= INSTRUCTIONS_LIMIT
		? text
		: `${text.slice(0, INSTRUCTIONS_LIMIT - 1)}…`;
}
