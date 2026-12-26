# keygate

A thin local [MCP](https://modelcontextprotocol.io) gateway for keyed generation APIs.

keygate runs as one long-lived daemon on a Mac and sits between an MCP client
(Claude Code, or any client speaking MCP 2026-07-28 over Streamable HTTP) and
third-party generation services. It holds the API keys, runs long generations
in the background, and returns **file paths and metadata**, never secrets and
never inline file bytes.

> Status: early. Built and tested on macOS with Node 22. Interfaces may change.

## Providers

| Provider     | Kind                                                  | Tools                                                                                                                                             |
| ------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local audio  | native, local (MLX on Apple Silicon)                  | `tts_speak`, `transcribe`, `voices_list`                                                                                                          |
| Render       | native, local (HyperFrames, headless Chrome)          | `video_render`, `video_lint`                                                                                                                      |
| ElevenLabs   | native (REST)                                         | `elevenlabs_text_to_speech`, `elevenlabs_text_to_sound_effects`, `elevenlabs_compose_music`, `elevenlabs_search_voices`, `elevenlabs_list_models` |
| fal.ai       | native (queue REST)                                   | `fal_run`, `fal_model_info`                                                                                                                       |
| OpenAI image | native, drives the `codex` CLI (ChatGPT plan)         | `openai_image`                                                                                                                                    |
| Meshy        | proxy (official `@meshy-ai/meshy-mcp-server`, pinned) | generation, post-processing, task status and download tools (`meshy_*`)                                                                           |
| YouTube      | native (Data API v3)                                  | `youtube_upload`                                                                                                                                  |
| Ollama       | native, local, keyless                                | `ollama_generate`                                                                                                                                 |
| Code review  | native, drives the `codex` CLI                        | `openai_review`                                                                                                                                   |

Every gateway also serves `job_status` and `job_cancel`.

- **Native** adapters call the provider's API directly.
- **Proxy** adapters spawn the provider's own stdio MCP server with the key in
  its environment, expose an allow-listed subset of its tools, and forward calls.
- Paid remote jobs (fal.ai, YouTube uploads, Meshy status polls) record the
  provider's job or session id before polling, so a gateway restart resumes them.
  A shutdown never cancels paid work at the provider; only `job_cancel` does.

### Local audio

A small Python service in `engines/` (uv project, `mlx-audio`, `mlx-whisper`)
runs as a child process of the gateway on 127.0.0.1 with a per-run token.
Models download to `<stateDir>/models` on first use; one TTS model stays loaded.

- `tts_speak`: Qwen3-TTS 1.7B (English and 9 other languages, no Hungarian,
  Apache-2.0) or Higgs TTS 3 4B (100+ languages including Hungarian). Higgs is
  under a research and non-commercial license with a Creator Use Grant: monetized
  content on your own channels is allowed if you credit Boson AI. Results from
  Higgs carry the required attribution line.
- `tts_read`: a long text into one mp3/wav: split into sentences, spoken, joined
  with short pauses.
- Each generated piece is capped at roughly twice normal speech length; a piece
  that runs on is regenerated once, and anything still suspicious (too long or
  too short for its text) is reported as a `warning` in the result.
- The text given to `tts_speak` and `tts_read` is never written to disk by the
  gateway: the job database keeps only its length and a hash (`privateFields`);
  rows from before this rule are scrubbed and the database vacuumed at start.
  Only the audio file you asked for remains. Likewise the transcript text of
  `transcribe` is kept in memory only (until the job's TTL, so polling still
  returns it); the database keeps a marker, and the `.transcript.json` file you
  asked for is the durable copy (`privateResultBlocks`).
- `transcribe`: Whisper large-v3-turbo with word timestamps, written to JSON.
  Leading silence is skipped before transcription; timestamps stay relative to
  the original file.
- Voices for cloning are registered with `keygate voice add` and stored only in
  `<stateDir>/voices` (0700, excluded from Time Machine). Tools refer to them by
  name; file paths never leave the gateway. Clone only your own voice, or a voice
  whose owner agreed in writing.

Heavy local work (TTS, transcription, render, Ollama) waits for one shared GPU
slot (`gpuSlots`, default 1) instead of running side by side; queued jobs show
`waiting for gpu` and can be cancelled.

### Code review

`openai_review` runs `codex exec review` (uncommitted changes or against a base
branch) under a codex permission profile that can read the repository and the
macOS platform minimum but no other user files: not the gateway's state, not
`~/.codex`, not `/tmp`. codex's built-in `read-only` sandbox is not used,
because it only blocks writes. Tools beyond the shell (connected-account apps,
plugins, browser and computer use, sub-agents, hooks) are disabled for the
review, and the user's codex config and exec rules are not loaded. Models are
tried in order. On a quota or rate-limit failure the next model is tried once.
Reviews always run as a task or job. `openai_image` uses the same locked-down
session with only image generation enabled.

### YouTube

`youtube_upload` is private by default. Public and scheduled publishing are
refused unless `providers.youtube.allowPublic` is `true`. The synthetic-media
disclosure (`contains_synthetic_media`) is a required argument. Authorize once:

```sh
./bin/keygate secret set youtube_client_id      # OAuth client (Desktop app) from Google Cloud
./bin/keygate secret set youtube_client_secret
./bin/keygate youtube auth                       # opens a 127.0.0.1 callback; stores the refresh token
```

### Google reports

Read-only reports per named project. A project lists the properties it may
read; a tool call names the project and can query nothing else.

```sh
./bin/keygate project set mysite --ga4 123456789 --gsc sc-domain:example.com \
  --admob pub-1234567890123456 --ads 123-456-7890 --ads-login 111-222-3333
./bin/keygate secret set google_service_account   # key JSON; add its email to GA4 (Viewer) and Search Console
./bin/keygate secret set google_client_id         # OAuth client (Desktop app) for AdMob and Google Ads
./bin/keygate secret set google_client_secret
./bin/keygate google auth                          # scopes: admob.report, adwords
```

Google Ads uses API v26 without a developer token (sunset 2026-09-09); reading
production accounts needs the Cloud project's Explorer access level or higher.
Only GAQL `SELECT` queries are accepted. Publish the OAuth consent screen to
"In production": refresh tokens of apps in "Testing" expire after 7 days.

A generic `local_tts_speak` adapter for any TTS server on localhost is also
included, disabled by default (`providers.localTts`).

## Web UI

`keygate ui` prints a one-time login link (valid 10 minutes) for the local web
UI on `127.0.0.1:7412`. From another machine, open an SSH tunnel first
(`ssh -N -L 7412:127.0.0.1:7412 <user>@<host>`). Pages:

- **Read aloud**: paste any text, pick a voice, get one audio file to play or download.
- **Voice lab**: try a voice with tempo, temperature and seed, save the values
  as the voice's defaults, add or delete voices.
- **Projects**: the report projects and their Google property ids.
- **Status**: recent jobs (with cancel) and the available tools.

Over Tailscale (only your own devices, no tunnel): on the gateway machine run
`tailscale serve --bg 7412`, then in `config.json`:

```json
{
	"ui": {
		"allowedHosts": ["mini.tail1234.ts.net"],
		"tailscaleLogins": ["you@github"],
		"sessionDays": 30
	}
}
```

`allowedHosts` accepts that name (HTTPS only; cookies get `Secure`).
Devices of the accounts in `tailscaleLogins` need no login link: the page sends
them to port 7413 (`loginPort`), where keygate listens on the machine's Tailscale
addresses, asks Tailscale whose device is connecting, and sets the session
cookie. The gateway machine itself and tagged devices are refused there and use a
link from `keygate ui`. The `Tailscale-User-Login` header is never trusted, since
any program on the gateway machine can send it. Restrict
the machine to your own account with a Tailscale grant. Sessions are stored
hashed and survive restarts (`sessionDays`, sliding).

The session cookie is HttpOnly and SameSite=Strict; every request checks Host,
every write also checks Origin, and the page runs under a strict
Content-Security-Policy. Audio is written to `ui.outputDir` (default
`<first allowed root>/keygate-ui`), and only files under the allowed roots are
served.

## Instructions and skills for the agent

- **Server instructions** (sent with `server/discover`, loaded by Claude Code at
  every session start, about 2,300 characters): a map of which tool to use for
  which job and the common rules, built from the tools that are enabled. Tool
  schemas stay deferred until needed, so the agent fetches the right tool
  directly instead of exploring.
- **Skills over MCP** (`io.modelcontextprotocol/skills`): step-by-step workflows
  in `skills/<name>/SKILL.md`, offered as `keygate:<name>` and loaded only when
  needed: `local-audio`, `video-render`, `elevenlabs`, `fal`, `meshy`. A skill is
  offered only if its provider is enabled. Claude Code supports MCP skills from
  v2.1.331 (beta, interactive sessions; not in `claude -p`), so the essentials
  are also in the server instructions.

## How long calls work

Every tool call writes a job row to SQLite before the provider is contacted.
If the call has not finished after 10 seconds:

- if the client declared the
  [`io.modelcontextprotocol/tasks`](https://github.com/modelcontextprotocol/ext-tasks)
  extension, the gateway answers with a **task handle**, and the client polls
  `tasks/get` (`tasks/cancel` and `tasks/update` are served too);
- otherwise it answers with a **job id**, and the client polls `job_status`
  (`wait_seconds` up to 30 holds the request until the job finishes).

Both paths return the same final result. In Claude Code, interactive sessions
use the task path and show the call under `/tasks`. A plain `claude -p` run
does not declare tasks and uses `job_status`.

A daemon restart resumes jobs that can be resumed safely (read-only calls such
as status checks or downloads). Any other interrupted job is marked
`failed: interrupted`, and the provider's own job id is kept for recovery.

## Security model

- Listens on `127.0.0.1` only. Requests must carry the bearer token, a
  `Host` of `127.0.0.1:<port>` or `localhost:<port>`, and no `Origin` header,
  so browsers are refused.
- The token is stored only as a SHA-256 hash.
- Secrets live in one JSON file (mode `0600`, excluded from Time Machine) in
  the state directory (mode `0700`). The CLI can set, rotate and remove them,
  but nothing can read a value back.
- Secrets are resolved inside the daemon at call time. A redaction filter (known
  secret values plus common key patterns) runs over every result, error,
  stored job and log line.
- File inputs and outputs are paths. The gateway resolves them (following
  symlinks) and refuses anything outside the configured allowed roots, before
  any provider is contacted. A root on an external volume that is not mounted
  is refused, instead of creating the path on the internal disk.
- Limits: concurrent jobs (global and per adapter) and jobs started per hour.

## Setup

Requirements: macOS, Node 22.23+ (see `.node-version`), pnpm.

```sh
pnpm install
uv sync --frozen --project engines            # local audio engines (Apple Silicon)
node_modules/.bin/hyperframes browser ensure  # headless Chrome for video_render

./bin/keygate token rotate          # prints the client token once; keep it
./bin/keygate secret set elevenlabs # reads the value from stdin
./bin/keygate secret set meshy
./bin/keygate secret list           # shows set/unset and the last 4 characters
```

The state directory defaults to `~/Library/Application Support/keygate`
(override with `KEYGATE_STATE_DIR`). Machine-specific settings go in
`config.json` there, for example:

```json
{
	"allowedRoots": ["/Users/you/Projects", "/Volumes/External/Media"],
	"providers": { "ollama": { "defaultModel": "qwen3:8b" } }
}
```

Other keys: `port` (default 7411), `promoteAfterMs` (10000),
`maxConcurrentJobs` (4), `maxJobsPerHour` (60, 0 disables; counts only calls
that cost money or plan quota: ElevenLabs generation, fal_run, Meshy tasks,
openai_image, openai_review; local and free tools never count), and `enabled`
per provider.

Run it in the foreground with `pnpm start`, or install it as a LaunchAgent
(KeepAlive, logs in `<stateDir>/logs/`):

```sh
./bin/keygate install --no-update   # daemon only; see Self-update for the updater
./bin/keygate doctor                # config, keys, providers, daemon, launchd
```

Then add it to Claude Code:

```sh
claude mcp add --transport http keygate http://127.0.0.1:7411/mcp \
  --header "Authorization: Bearer <token>"
```

## Self-update

For a headless machine, `keygate install` also adds an hourly LaunchAgent that
runs `keygate update`:

1. It runs only on a clean `main` checkout, and only for a fast-forward to
   `origin/main`.
2. **Every** new commit must carry an SSH signature from a key listed in
   `<stateDir>/allowed_signers`. That file lives outside the repository, so a
   commit cannot add its own signer.
3. It waits until no job is running.
4. It runs `pnpm install --frozen-lockfile`, `pnpm check` and `pnpm test`,
   then restarts the daemon and waits for it to answer.
5. On any failure it resets to the previous commit, reinstalls, restarts, and
   never retries that commit.

Set up signing on the machine you commit from:

```sh
git config gpg.format ssh
git config user.signingkey ~/.ssh/id_ed25519.pub
git config commit.gpgsign true
```

On the gateway machine, list the public key that may sign:

```sh
echo "you@example.com namespaces=\"git\" $(cat id_ed25519.pub)" \
  > ~/Library/Application\ Support/keygate/allowed_signers
```

## CLI

```
keygate secret set|rotate <name>   value from stdin
keygate secret rm <name>
keygate secret list
keygate token rotate
keygate jobs list
keygate jobs show <id>
keygate voice add <name> --file <audio> --lang <en|hu> --text "<transcript>"
keygate voice list | rm <name>
keygate voice set <name> [--speed 1.05] [--temperature 0.8]
keygate ui
keygate youtube auth
keygate google auth
keygate project set <name> [--ga4 ..] [--gsc ..] [--admob ..] [--ads ..] [--ads-login ..]
keygate project list | rm <name>
keygate doctor
keygate install [--no-update]
keygate uninstall
keygate restart
keygate update
```

## Development

```sh
pnpm test    # vitest
pnpm check   # tsc + biome
```

Built on the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`,
`/client`, `/node`) with the wire schemas from `@modelcontextprotocol/ext-tasks`.
The SDK does not yet ship a server-side Tasks module. `src/tasks.ts` implements
one behind a single seam, so it can be replaced when the SDK's version lands.
