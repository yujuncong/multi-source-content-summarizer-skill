# Setup and least-privilege protocol guide

Run the guided setup, then run the doctor before processing sources. Enable only the connectors needed for the intended workflow. Disabled connectors do not require credentials and do not make the doctor fail as a whole.

Secrets belong in environment variables or an operating-system secret store. Do not put API keys, client secrets, access or refresh tokens, cookies, signed URLs, or authorization headers in YAML, Markdown, logs, command history, screenshots, or support reports. The examples below deliberately contain no credential values.

## Model capabilities

Configure transcription, vision, and summary independently. For each capability, select `openai` or `openai-compatible`, use an HTTPS base URL for a compatible provider, discover models when the provider supports listing, or enter a model ID manually. Setup performs a capability-specific probe; a model listed by a provider is not necessarily able to accept audio, images, or text generation.

For OpenAI, create a project and key only through the [OpenAI API key page](https://platform.openai.com/api-keys) and follow the [official API quickstart](https://platform.openai.com/docs/quickstart). Requests use HTTPS with an `Authorization: Bearer` header. Restrict the key to the project and endpoints required by the selected capabilities. For an OpenAI-compatible provider, use that provider's official console and documentation and verify its TLS base URL; compatibility must not be assumed from an unaffiliated proxy.

## Baidu OAuth 2.0

Register an application through the [Baidu Developer Center](https://developer.baidu.com/). Use the OAuth 2.0 authorization-code flow with an exact registered HTTPS redirect URI. Request only the read scopes required by the enabled Baidu source, keep the client secret out of config files, and store refresh tokens as secrets. Do not use password collection, copied browser sessions, or undocumented endpoints.

The doctor uses only an authenticated read-only identity request. It does not authorize the application, exchange authorization codes, or mutate account data.

## X API

Apply and create an app in the [X Developer Portal](https://developer.x.com/en/portal/dashboard). Use the [official authentication guidance](https://docs.x.com/fundamentals/authentication/overview). App-only Bearer authentication is preferred when the required read endpoint supports it; otherwise use OAuth 2.0 Authorization Code with PKCE and only `tweet.read` and `users.read`. The [X API v2 authentication mapping](https://docs.x.com/fundamentals/authentication/guides/v2-authentication-mapping) identifies the authentication methods and scopes accepted by each endpoint.

Do not request write, direct-message, offline, or account-management permissions for read-only ingestion. The doctor performs a minimal `GET` identity/read request and never posts, follows, likes, or deletes content.

## Feishu

Create an enterprise app in the [Feishu Open Platform](https://open.feishu.cn/app) and add bot capability only if the destination workflow needs it. Choose one identity deliberately:

- `tenant_access_token` for resources owned or explicitly shared with the app/bot.
- OAuth `user_access_token` when publishing must act as a consenting user.

Follow Feishu's [API permission guide](https://open.feishu.cn/document/server-docs/application-scope/introduction) and select only the exact document/drive scopes shown on the API operations used by the workflow. Restrict the app's data-access range as described in [Configure app data permissions](https://open.feishu.cn/document/home/introduction-to-scope-and-authorization/configure-app-data-permissions). Do not grant broad contact, mail, task, or organization access unless a separately enabled feature requires it.

The doctor checks basic app/bot availability with a read-only `GET`. It does not create documents, send messages, or alter permissions.

## Obsidian filesystem access

Select one authorized vault directory; see [How Obsidian stores data](https://help.obsidian.md/Files+and+folders/How+Obsidian+stores+data). Keep the cache outside the vault and ensure neither directory contains the other. Grant the process read/write access only to the selected vault and its separate cache location.

The doctor creates one uniquely named canary only inside `<vault>/.mscs-health`, deletes that canary immediately, and removes `.mscs-health` only when the doctor created it and it is empty. It does not modify notes or existing vault metadata.

## Local media and OCR tools

- Install `ffmpeg` and `ffprobe` from the [official FFmpeg download page](https://ffmpeg.org/download.html); command documentation is on the [FFmpeg documentation page](https://ffmpeg.org/documentation.html).
- Install `yt-dlp` from its [official installation guide](https://github.com/yt-dlp/yt-dlp/wiki/Installation). Use it only for sources you are authorized to access and in accordance with the source service's terms; setup provides no access-control bypass instructions.
- Install Tesseract and the exact OCR language data required by expected sources. The maintained language files are published in the official [tesseract-ocr/tessdata repository](https://github.com/tesseract-ocr/tessdata). Avoid installing unnecessary language packs.

Binary health checks execute each program directly with `--version` and shell execution disabled. A missing optional binary or unavailable connector appears as one capability failure or skip; other working capabilities remain available.

## Bilibili authenticated mode

Leave authenticated mode disabled unless an authorized account and workflow require it. Setup may accept an existing session secret through the secret input channel, but this guide does not describe extracting cookies, defeating challenges, or accessing restricted content. Prefer public endpoints and comply with the [Bilibili user agreement](https://www.bilibili.com/blackboard/protocal/licence.html).
