# Setup

Copy `.env.example` to `.env`, then configure only the services required for the requested workflow:

- Set `AI_PROVIDER` to the selected neutral provider adapter (for example, `openai-compatible`).
- Set `AI_API_KEY` for that provider and `OPENAI_COMPATIBLE_BASE_URL` to its explicit OpenAI-compatible API base URL.
- Set `TRANSCRIPTION_MODEL_ID`, `VISION_MODEL_ID`, and `SUMMARY_MODEL_ID` independently so each processing stage uses an intentional model.
- Set `OBSIDIAN_VAULT_PATH` to an authorized local vault when publishing to Obsidian.
- Set `FEISHU_APP_ID` and `FEISHU_APP_SECRET` for an authorized Feishu app when publishing to Feishu.

Keep `.env` local, grant the narrowest required permissions, and run `npm run doctor` before processing sources. Check whether required values are set, but never print or echo API keys, app secrets, tokens, cookies, or signed URLs.
