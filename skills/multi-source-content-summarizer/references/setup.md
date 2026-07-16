# Setup and least-privilege protocol guide

Run `mscs setup`, which writes non-secret settings to `mscs.config.yaml` and secrets to the gitignored `.env`, then run `mscs doctor` or `mscs doctor --json` before processing sources. Existing files are backed up before atomic replacement, unknown YAML settings and environment variables are preserved, and only the newest three backups per file are retained. `.env`, its temporary files, and `.env.bak-*` are gitignored. The live secret file and every retained secret backup are set to mode `0600`; on Windows, where POSIX mode bits are not fully representable, chmod is best-effort and access remains governed by the user's ACL. Enable only the connectors needed for the intended workflow. Disabled connectors do not require credentials and do not make the doctor fail as a whole.

Secrets belong in environment variables or an operating-system secret store. Secret prompts suppress terminal echo on TTY input and do not echo piped non-TTY input; cancellation and timeout still apply. Do not put API keys, client secrets, access or refresh tokens, cookies, signed URLs, or authorization headers in YAML, Markdown, logs, command history, screenshots, or support reports. The examples below deliberately contain no credential values.

## Model capabilities

Configure transcription, vision, and summary independently. For each capability, select `openai` or `openai-compatible`, use an HTTPS base URL for a compatible provider, discover models when the provider supports listing, or enter a model ID manually. Base URLs may contain a normalized path but no user information, query, or fragment. Setup performs a capability-specific probe when credentials are already available; otherwise doctor performs the provider check later. A model listed by a provider is not necessarily able to accept audio, images, or text generation.

Doctor parses the provider's `/models` response and fails a capability when its selected ID is absent. A successful listing proves only that the endpoint and model exist: unless a capability probe proves the modality, the result is a warning (`verified: false`), not a claim that audio, image, or generation behavior is available.

For OpenAI, create a project and key only through the [OpenAI API key page](https://platform.openai.com/api-keys) and follow the [official API quickstart](https://platform.openai.com/docs/quickstart). Requests use HTTPS with an `Authorization: Bearer` header. Restrict the key to the project and endpoints required by the selected capabilities. For an OpenAI-compatible provider, use that provider's official console and documentation and verify its TLS base URL; compatibility must not be assumed from an unaffiliated proxy.

Different capabilities may use different providers and credentials. Set `TRANSCRIPTION_API_KEY`, `VISION_API_KEY`, and `SUMMARY_API_KEY` independently. `AI_API_KEY` (or the legacy `OPENAI_API_KEY`) is only a common fallback for capabilities without a dedicated key.

## Baidu OAuth 2.0

Register an application through the [Baidu Developer Center](https://developer.baidu.com/). Complete Baidu's OAuth 2.0 authorization-code flow through the official application outside this CLI, using one exact, fixed loopback redirect such as `http://127.0.0.1:53682/oauth/baidu/callback` and only the read scopes required by the source. Register the identical scheme, address, port, and path in the developer console; do not use a wildcard port or `localhost` in one place and `127.0.0.1` in the other. Version 1 setup then accepts the resulting access token through the secret prompt and stores it as `BAIDU_ACCESS_TOKEN`; YAML records `oauth2-access-token` mode. Renew an expired token through the same official OAuth application flow. Do not enter a client secret, authorization code, or refresh token into the access-token prompt, and do not use password collection, copied browser sessions, or undocumented endpoints.

Doctor sends that exact `BAIDU_ACCESS_TOKEN` as Baidu's documented `access_token` query parameter on the authenticated read-only identity request and rejects HTTP 200 responses that contain Baidu's business-error envelope. Request URLs and thrown network errors are normalized to static capability messages, so the query token is never copied into JSON, human-readable output, logs, or error text. Doctor does not authorize the application, exchange authorization codes, or mutate account data.

## X API

Apply and create an app in the [X Developer Portal](https://developer.x.com/en/portal/dashboard). Version 1 supports only an OAuth 2.0 Authorization Code with PKCE user-context access token with `tweet.read` and `users.read`; follow the [official OAuth 2.0 Authorization Code with PKCE guide](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code). The [X API v2 authentication mapping](https://docs.x.com/fundamentals/authentication/guides/v2-authentication-mapping) identifies the scopes accepted by each endpoint. App-only authentication is not accepted by this version; it may be added as an explicit future mode rather than silently sharing the user-token field.

Do not request write, direct-message, offline, or account-management permissions for read-only ingestion. Doctor performs `GET https://api.x.com/2/users/me` with the selected user-context token and never posts, follows, likes, or deletes content.

## Feishu

Create an enterprise app in the [Feishu Open Platform](https://open.feishu.cn/app) and add bot capability. The recommended `app-bot` mode stores the App ID, `chat_id` or `open_id` target, fixed schedule `0 10 * * *`, and timezone `Asia/Shanghai` in YAML; the App Secret is stored only in `.env`. The bot exchanges the credentials with `POST /open-apis/auth/v3/tenant_access_token/internal`, uploads the complete Markdown attachment with `POST /open-apis/im/v1/files`, and sends text/file messages with `POST /open-apis/im/v1/messages?receive_id_type=chat_id|open_id`. Users must not pre-fill or persist a tenant token.

The optional `lark-cli-user` mode performs the two sends as the already authenticated consenting user. Install and authenticate `lark-cli` separately, grant only `im:message` and `im:message.send_as_user`, then run `lark-cli auth status --verify` before starting the scheduler. Select the mode explicitly and keep its local credential store private. The process invokes the real `lark-cli im +messages-send` command with literal argument arrays, shell execution disabled, `--as user`, bounded output/time, and durable per-step receipts; app credentials are neither requested nor used in this mode.

For `app-bot`, grant only `im:message:send_as_bot` and `im:resource`, publish a usable app version, add the bot to the target group (for `chat_id`) or include the target user in the app availability range (for `open_id`), and follow Feishu's [API permission guide](https://open.feishu.cn/document/server-docs/application-scope/introduction). Restrict the app's data-access range as described in [Configure app data permissions](https://open.feishu.cn/document/home/introduction-to-scope-and-authorization/configure-app-data-permissions). Do not grant broad contact, mail, task, or organization access.

The scheduler sends Shanghai date D on D+1 at 10:00. Empty days are skipped. A target/date database key provides permanent idempotency beyond Feishu's one-hour UUID deduplication window. Text, upload, and file-message receipts are persisted separately so a partial retry does not repeat a confirmed successful step. Use `mscs-digest preview YYYY-MM-DD`, `mscs-digest send YYYY-MM-DD`, or `mscs-digest schedule`; preview output reports only identifiers/counts and never prints digest content.

After the required token exchange, doctor checks basic app/bot availability with a read-only `GET`. Both HTTP status and Feishu's business `code === 0` are required, and the returned bot must contain a valid identity. Doctor does not create documents, send messages, or alter permissions.

## Obsidian filesystem access

Select one authorized vault directory; see [How Obsidian stores data](https://help.obsidian.md/Files+and+folders/How+Obsidian+stores+data). Keep the cache outside the vault and ensure neither directory contains the other. Grant the process read/write access only to the selected vault and its separate cache location.

The doctor creates one uniquely named canary only inside `<vault>/.mscs-health`, deletes that canary immediately, and removes `.mscs-health` only when the doctor created it and it is empty. It does not modify notes or existing vault metadata.

## Local media and OCR tools

- Install `ffmpeg` and `ffprobe` from the [official FFmpeg download page](https://ffmpeg.org/download.html); command documentation is on the [FFmpeg documentation page](https://ffmpeg.org/documentation.html).
- Install `yt-dlp` from its [official installation guide](https://github.com/yt-dlp/yt-dlp/wiki/Installation). Use it only for sources you are authorized to access and in accordance with the source service's terms; setup provides no access-control bypass instructions.
- OCR is optional by default and uses the system `tesseract` CLI, not the bundled JavaScript package. Install Tesseract and the exact OCR language data required by expected sources. The maintained language files are published in the official [tesseract-ocr/tessdata repository](https://github.com/tesseract-ocr/tessdata). If the CLI or requested language data is missing, media preparation continues without OCR text and returns an explicit warning; cancellation, timeout, and unexpected OCR defects still fail the operation. Avoid installing unnecessary language packs.

Binary health checks execute each program directly with its version flag and shell execution disabled. A missing optional binary or unavailable connector appears as one capability failure or skip; other working capabilities remain available.

For an authorized local audio/video source, use MCP source kind `local` with an absolute file path. The connector accepts only supported real regular files, rejects relative paths, symlinks, junctions, and unsupported extensions, and copies the input into the private job cache. The original file remains untouched. The raw local path is stored only as the private durable acquisition locator and is omitted from public job status and logs.

## Bilibili authenticated mode

Leave authenticated mode disabled unless an authorized account and workflow require it. Setup may accept an existing session secret through the secret input channel, but this guide does not describe extracting cookies, defeating challenges, or accessing restricted content. Prefer public endpoints and comply with the [Bilibili user agreement](https://www.bilibili.com/blackboard/protocal/licence.html).

## Runtime bootstrap security

The release includes a bundled runtime, so `npm run mcp`, `npm run worker`, and `npm run digest -- schedule` load `mscs.config.yaml` and `.env` without an extra bootstrap file. Advanced deployments may override composition with `MSCS_RUNTIME_MODULE`. Set it only to a trusted, user-owned local JavaScript bootstrap. The value must be an absolute path to a real regular `.js`, `.mjs`, or `.cjs` file; relative paths, symlinks, junctions, and other extensions are rejected before import. Never point it at downloaded or shared code that has not been reviewed, because a runtime bootstrap executes with the same local permissions as the summarizer.

## Codex MCP and operations

Local Codex clients share `~/.codex/config.toml`; trusted repositories may use `.codex/config.toml`. Add an STDIO server with `[mcp_servers.multi-source-content-summarizer]`, `command = "node"`, an absolute `args` entry for `dist/bin/mcp.js`, optional `cwd`, and only the required `env_vars`. The equivalent CLI form is `codex mcp add multi-source-content-summarizer -- node <absolute-dist-bin-mcp.js>`. Restart the client, then verify with `/mcp` or `codex mcp list`.

Run a worker continuously with `npm run worker`. Run `npm run digest -- schedule` continuously, or register a Windows daily task at 10:00 that invokes `node <absolute-dist-bin-digest.js> send <yesterday-YYYY-MM-DD>` while the machine uses Asia/Shanghai time. Use `preview YYYY-MM-DD`, `send YYYY-MM-DD`, and the explicit `--retry-terminal` option for manual diagnosis and recovery. The digest for Shanghai date D is sent on D+1.

Successful jobs delete their copied/downloaded media, extracted audio, checkpoint files, and non-retained frames only after verified Obsidian publication. Content-hashed screenshots copied into the vault are retained. Failed jobs keep only their owned cache for 24 hours, after which cleanup may remove it. Never point the cache at the vault or place either root inside the other.
