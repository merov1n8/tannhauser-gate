# keygate

A thin local [MCP](https://modelcontextprotocol.io) gateway for keyed generation APIs.

keygate runs as one long-lived daemon on a Mac and sits between an MCP client
(Claude Code, or any client speaking MCP 2026-07-28 over Streamable HTTP) and
third-party generation services. It holds the API keys, runs long generations
in the background, and returns **file paths and metadata**, never secrets and
never inline file bytes.

> Status: early. Built and tested on macOS with Node 22. Interfaces may change.

## Providers

| Provider    | Kind                                                  | Tools                                                                                                                                             |
| ----------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| ElevenLabs  | native (REST)                                         | `elevenlabs_text_to_speech`, `elevenlabs_text_to_sound_effects`, `elevenlabs_compose_music`, `elevenlabs_search_voices`, `elevenlabs_list_models` |
| Meshy       | proxy (official `@meshy-ai/meshy-mcp-server`, pinned) | generation, post-processing, task status and download tools (`meshy_*`)                                                                           |
| Ollama      | native, local, keyless                                | `ollama_generate`                                                                                                                                 |
| Code review | native, drives the `codex` CLI                        | `openai_review`                                                                                                                                   |

Every gateway also serves `job_status` and `job_cancel`.

- **Native** adapters call the provider's API directly.
- **Proxy** adapters spawn the provider's own stdio MCP server with the key in
  its environment, expose an allow-listed subset of its tools, and forward calls.

`openai_review` runs `codex exec review` (uncommitted changes or against a base
branch) under a codex permission profile that can read the repository and the
macOS platform minimum but no other user files: not the gateway's state, not
`~/.codex`, not `/tmp`. codex's built-in `read-only` sandbox is not used,
because it only blocks writes. Tools beyond the shell (connected-account apps,
plugins, browser and computer use, sub-agents, hooks) are disabled for the
review, and the user's codex config and exec rules are not loaded. Models are
tried in order. On a quota or rate-limit failure the next model is tried once.
Reviews always run as a task or job.

Planned: a generic adapter for a local TTS HTTP endpoint.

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
`maxConcurrentJobs` (4), `maxJobsPerHour` (60, 0 disables), and `enabled` per
provider.

Start the daemon and add it to Claude Code:

```sh
pnpm start
claude mcp add --transport http keygate http://127.0.0.1:7411/mcp \
  --header "Authorization: Bearer <token>"
```

## CLI

```
keygate secret set|rotate <name>   value from stdin
keygate secret rm <name>
keygate secret list
keygate token rotate
keygate jobs list
keygate jobs show <id>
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
