// keygate UI. Data is always written with textContent / DOM nodes, never innerHTML.
const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
	const e = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (k === "onclick") e.addEventListener("click", v);
		else if (v !== undefined && v !== null) e.setAttribute(k, v);
	}
	for (const c of children)
		e.append(c instanceof Node ? c : document.createTextNode(c ?? ""));
	return e;
}

function toast(msg) {
	const t = $("toast");
	t.textContent = msg;
	t.classList.add("show");
	clearTimeout(toast.timer);
	toast.timer = setTimeout(() => t.classList.remove("show"), 3500);
}

async function api(path, opts = {}) {
	const res = await fetch(`/api/${path}`, {
		method: opts.method ?? "GET",
		headers: opts.body ? { "content-type": "application/json" } : {},
		body: opts.body ? JSON.stringify(opts.body) : undefined,
	});
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
	return body;
}

// Tabs
for (const b of document.querySelectorAll("nav button")) {
	b.addEventListener("click", () => {
		for (const x of document.querySelectorAll("nav button"))
			x.classList.toggle("active", x === b);
		for (const s of document.querySelectorAll(".tab"))
			s.classList.toggle("active", s.id === b.dataset.tab);
		if (b.dataset.tab === "status") loadStatus();
	});
}

// Jobs: start through the engine, then follow until terminal.
/** How long one part may reasonably take before we flag it (chars/6 s of audio, twice, plus model load). */
const slowAfterS = (text) => Math.round((text.length / 6 + 3) * 2 + 30);

async function runJob(tool, args, out, button) {
	out.replaceChildren(el("div", {}, "Starting…"));
	button.disabled = true;
	let last; // latest progress, kept to show where a job stopped
	try {
		const { job_id } = await api("run", {
			method: "POST",
			body: { tool, args },
		});
		const cancel = el(
			"button",
			{
				type: "button",
				onclick: () => api(`jobs/${job_id}`, { method: "DELETE" }),
			},
			"Cancel",
		);
		const line = el("div", {}, "Working…");
		const current = el("div", { class: "mono part" });
		out.replaceChildren(line, cancel, current);
		for (;;) {
			const j = await api(`jobs/${job_id}?wait=5`);
			if (j.progress) last = j.progress;
			if (j.status === "working") {
				if (j.message === "waiting for gpu") {
					line.textContent =
						"Waiting for the GPU (another local job is running)…";
				} else if (last && last.done < last.total) {
					const secs = Math.round((Date.now() - last.at) / 1000);
					const slow = last.current && secs > slowAfterS(last.current);
					line.textContent = `Part ${last.done + 1} of ${last.total} · ${secs}s on this part${slow ? " · taking unusually long, check this text:" : ""}`;
					line.className = slow ? "status-failed" : "";
					current.textContent = last.current ?? "";
				} else line.textContent = "Generating…";
				continue;
			}
			showResult(j, out, last);
			return j;
		}
	} catch (e) {
		out.replaceChildren(el("div", { class: "status-failed" }, e.message));
	} finally {
		button.disabled = false;
	}
}

function showResult(job, out, last) {
	const text = job.result?.content?.[0]?.text ?? "";
	if (job.status !== "completed") {
		const nodes = [
			el("div", { class: "status-failed" }, `${job.status}: ${text}`),
		];
		if (last?.current && last.done < last.total) {
			// Where it stopped: the text of the part in progress, to inspect later.
			nodes.push(
				el("div", {}, `Stopped at part ${last.done + 1} of ${last.total}:`),
				el("div", { class: "mono part" }, last.current),
			);
		}
		out.replaceChildren(...nodes);
		return;
	}
	let meta;
	try {
		meta = JSON.parse(text);
	} catch {
		out.replaceChildren(el("div", {}, text));
		return;
	}
	const path = meta.path ?? meta.files?.[0]?.path;
	const src = `/api/audio?path=${encodeURIComponent(path)}`;
	const dur = meta.duration_s ?? meta.files?.[0]?.duration_s;
	const nodes = [
		el("audio", { controls: "", src, autoplay: "" }),
		el(
			"div",
			{},
			`${meta.engine} · ${meta.voice ?? "default voice"} · speed ${meta.speed} · ${dur}s · `,
			el("a", { href: src, download: path.split("/").pop() }, "download"),
			" · ",
			el("span", { class: "mono" }, path),
		),
	];
	if (meta.attribution)
		nodes.push(
			el(
				"div",
				{ class: "hint" },
				`Publishing? Credit required: ${meta.attribution}`,
			),
		);
	out.replaceChildren(...nodes);
}

// Voices
let voices = [];
let selected = null;
const SAMPLE = {
	en: "This is a short test of the voice, with a question at the end. Does it sound natural?",
	hu: "Ez egy rövid próba a hanggal, a végén egy kérdéssel. Természetesen hangzik?",
};

async function loadVoices() {
	voices = await api("voices");
	const pick = $("read-voice");
	const prev = pick.value;
	pick.replaceChildren(
		el("option", { value: "" }, "(engine default voice)"),
		...voices.map((v) =>
			el("option", { value: v.name }, `${v.name} (${v.lang})`),
		),
	);
	pick.value = prev;
	$("voices").tBodies[0].replaceChildren(
		...voices.map((v) =>
			el(
				"tr",
				{
					class: v.name === selected ? "sel" : undefined,
					onclick: () => selectVoice(v.name),
				},
				el("td", {}, v.name),
				el("td", {}, v.lang),
				el("td", {}, String(v.speed ?? 1)),
				el("td", {}, v.temperature ?? "default"),
				el("td", {}, v.note ?? ""),
			),
		),
	);
}

function selectVoice(name) {
	selected = name;
	const v = voices.find((x) => x.name === name);
	$("tune").classList.remove("hidden");
	$("tune-name").textContent = `${v.name} (${v.lang})`;
	if (
		!$("tune-text").value ||
		Object.values(SAMPLE).includes($("tune-text").value)
	)
		$("tune-text").value = SAMPLE[v.lang] ?? SAMPLE.en;
	$("tune-speed").value = v.speed ?? 1;
	$("tune-temp-default").checked = v.temperature === undefined;
	$("tune-temp").value = v.temperature ?? 0.8;
	syncTune();
	loadVoices();
}

function syncTune() {
	$("tune-speed-v").textContent = Number($("tune-speed").value).toFixed(2);
	$("tune-temp").disabled = $("tune-temp-default").checked;
	$("tune-temp-v").textContent = $("tune-temp-default").checked
		? "default"
		: Number($("tune-temp").value).toFixed(2);
}
for (const id of ["tune-speed", "tune-temp", "tune-temp-default"])
	$(id).addEventListener("input", syncTune);

$("tune-try").addEventListener("click", () => {
	const v = voices.find((x) => x.name === selected);
	const args = {
		lang: v.lang,
		voice: v.name,
		speed: Number($("tune-speed").value),
		items: [{ text: $("tune-text").value }],
		...($("tune-engine").value ? { engine: $("tune-engine").value } : {}),
		...($("tune-temp-default").checked
			? {}
			: { temperature: Number($("tune-temp").value) }),
		...($("tune-seed").value ? { seed: Number($("tune-seed").value) } : {}),
	};
	runJob("tts_speak", args, $("tune-out"), $("tune-try"));
});

$("tune-save").addEventListener("click", async () => {
	try {
		await api(`voices/${selected}`, {
			method: "PUT",
			body: {
				speed: Number($("tune-speed").value),
				temperature: $("tune-temp-default").checked
					? null
					: Number($("tune-temp").value),
			},
		});
		toast(`Saved defaults for ${selected}`);
		loadVoices();
	} catch (e) {
		toast(e.message);
	}
});

$("tune-delete").addEventListener("click", async () => {
	if (!selected || $("tune-delete").dataset.armed !== selected) {
		$("tune-delete").dataset.armed = selected;
		$("tune-delete").textContent = "Click again to delete";
		return;
	}
	await api(`voices/${selected}`, { method: "DELETE" });
	toast(`Deleted ${selected}`);
	selected = null;
	$("tune").classList.add("hidden");
	$("tune-delete").textContent = "Delete voice";
	loadVoices();
});

$("nv-add").addEventListener("click", async () => {
	try {
		await api("voices", {
			method: "POST",
			body: {
				name: $("nv-name").value,
				lang: $("nv-lang").value,
				path: $("nv-path").value,
				text: $("nv-text").value,
				note: $("nv-note").value || undefined,
			},
		});
		toast("Voice added");
		loadVoices();
	} catch (e) {
		toast(e.message);
	}
});

// Read aloud
$("read-lang").addEventListener("change", () => {
	if ($("read-lang").value !== "en") $("read-engine").value = "higgs";
});
$("read-voice").addEventListener("change", () => {
	const v = voices.find((x) => x.name === $("read-voice").value);
	if (v) $("read-lang").value = v.lang;
	// Only Higgs speaks Hungarian (and understands the control tags).
	if (v && v.lang !== "en") $("read-engine").value = "higgs";
});

$("read-go").addEventListener("click", () => {
	const text = $("read-text").value.trim();
	if (!text) return toast("Paste some text first.");
	const args = {
		text,
		lang: $("read-lang").value,
		format: $("read-format").value,
		...($("read-voice").value ? { voice: $("read-voice").value } : {}),
		...($("read-engine").value ? { engine: $("read-engine").value } : {}),
		...($("read-speed").value ? { speed: Number($("read-speed").value) } : {}),
		...($("read-name").value ? { file_name: $("read-name").value } : {}),
	};
	runJob("tts_read", args, $("read-out"), $("read-go"));
});

// Projects
let projects = {};
async function loadProjects() {
	projects = await api("projects");
	$("proj").tBodies[0].replaceChildren(
		...Object.entries(projects).map(([name, p]) =>
			el(
				"tr",
				{ onclick: () => fillProject(name) },
				el("td", {}, name),
				el("td", {}, p.ga4 ?? ""),
				el("td", {}, p.searchConsole ?? ""),
				el("td", {}, p.admob ?? ""),
				el(
					"td",
					{},
					p.ads
						? `${p.ads.customerId}${p.ads.loginCustomerId ? ` via ${p.ads.loginCustomerId}` : ""}`
						: "",
				),
				el("td", {}, p.note ?? ""),
			),
		),
	);
}

function fillProject(name) {
	const p = projects[name] ?? {};
	$("pj-name").value = name;
	$("pj-ga4").value = p.ga4 ?? "";
	$("pj-gsc").value = p.searchConsole ?? "";
	$("pj-admob").value = p.admob ?? "";
	$("pj-ads").value = p.ads?.customerId ?? "";
	$("pj-ads-login").value = p.ads?.loginCustomerId ?? "";
	$("pj-note").value = p.note ?? "";
}

$("pj-save").addEventListener("click", async () => {
	const val = (id) => $(id).value.trim() || undefined;
	const ads = val("pj-ads")?.replace(/-/g, "");
	const login = val("pj-ads-login")?.replace(/-/g, "");
	try {
		await api(`projects/${encodeURIComponent($("pj-name").value.trim())}`, {
			method: "PUT",
			body: {
				ga4: val("pj-ga4"),
				searchConsole: val("pj-gsc"),
				admob: val("pj-admob"),
				ads: ads
					? { customerId: ads, ...(login ? { loginCustomerId: login } : {}) }
					: undefined,
				note: val("pj-note"),
			},
		});
		toast("Project saved");
		loadProjects();
	} catch (e) {
		toast(e.message);
	}
});

$("pj-delete").addEventListener("click", async () => {
	const name = $("pj-name").value.trim();
	if (!name) return;
	await api(`projects/${encodeURIComponent(name)}`, { method: "DELETE" });
	toast(`Deleted ${name}`);
	loadProjects();
});

// Status
async function loadStatus() {
	const s = await api("status");
	$("st-roots").textContent =
		`Allowed roots: ${s.roots.join(", ") || "none"} · UI output: ${s.output_dir}`;
	$("st-tools").textContent = s.tools.join(", ");
	$("jobs").tBodies[0].replaceChildren(
		...s.jobs.map((j) =>
			el(
				"tr",
				{},
				el("td", {}, new Date(j.created).toLocaleString()),
				el("td", {}, j.tool),
				el("td", { class: `status-${j.status}` }, j.status),
				el("td", {}, j.message ?? ""),
				el(
					"td",
					{},
					j.status === "working"
						? el(
								"button",
								{
									onclick: async () => {
										await api(`jobs/${j.id}`, { method: "DELETE" });
										loadStatus();
									},
								},
								"Cancel",
							)
						: "",
				),
			),
		),
	);
}
setInterval(
	() => $("status").classList.contains("active") && loadStatus(),
	5000,
);

loadVoices().catch((e) => toast(e.message));
loadProjects().catch((e) => toast(e.message));

// Higgs inline control tags: click inserts the tag at the cursor in the text box.
const TAG_GROUPS = [
	[
		"Érzelem",
		"emotion",
		[
			["elation", "öröm"],
			["amusement", "derültség"],
			["enthusiasm", "lelkesedés"],
			["determination", "elszántság"],
			["pride", "büszkeség"],
			["contentment", "elégedettség"],
			["affection", "gyengédség"],
			["relief", "megkönnyebbülés"],
			["contemplation", "töprengés"],
			["confusion", "zavar"],
			["surprise", "meglepetés"],
			["awe", "ámulat"],
			["longing", "vágyakozás"],
			["arousal", "izgatottság"],
			["anger", "düh"],
			["fear", "félelem"],
			["disgust", "undor"],
			["bitterness", "keserűség"],
			["sadness", "szomorúság"],
			["shame", "szégyen"],
			["helplessness", "tehetetlenség"],
		],
	],
	[
		"Stílus",
		"style",
		[
			["singing", "éneklés"],
			["shouting", "kiabálás"],
			["whispering", "suttogás"],
		],
	],
	[
		"Tempó és hangmagasság",
		"prosody",
		[
			["speed_very_slow", "nagyon lassú"],
			["speed_slow", "lassú"],
			["speed_fast", "gyors"],
			["speed_very_fast", "nagyon gyors"],
			["pitch_low", "mély"],
			["pitch_high", "magas"],
			["expressive_high", "élénkebb, kifejezőbb"],
			["expressive_low", "visszafogottabb"],
		],
	],
	[
		"Szünet",
		"prosody",
		[
			["pause", "szünet"],
			["long_pause", "hosszú szünet"],
		],
	],
	[
		"Hanghatás",
		"sfx",
		[
			["laughter", "nevetés"],
			["sigh", "sóhaj"],
			["cough", "köhögés"],
			["crying", "sírás"],
			["screaming", "sikoly"],
			["humming", "dúdolás"],
			["sniff", "szipogás"],
			["sneeze", "tüsszentés"],
			["burping", "böfögés"],
		],
	],
];

function insertTag(tag) {
	const t = $("read-text");
	const start = t.selectionStart ?? t.value.length;
	const end = t.selectionEnd ?? start;
	t.setRangeText(tag, start, end, "end");
	t.focus();
}

for (const [title, kind, tags] of TAG_GROUPS) {
	$("tag-groups").append(
		el("h4", {}, title),
		el(
			"div",
			{ class: "chips" },
			...tags.map(([name, hu]) => {
				const tag = `<|${kind}:${name}|>`;
				return el(
					"button",
					{ type: "button", title: tag, onclick: () => insertTag(tag) },
					name,
					el("span", {}, hu),
				);
			}),
		),
	);
}
$("tag-groups").append(
	el(
		"p",
		{ class: "note" },
		"Hanghatás után írd ki hangutánzóval is, pl. <|sfx:laughter|>Haha.",
	),
);
