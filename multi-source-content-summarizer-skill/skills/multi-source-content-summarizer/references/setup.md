# Setup

Copy `.env.example` to `.env`, then configure only the services required for the requested workflow:

- Set `OPENAI_API_KEY` for model access.
- Set `OBSIDIAN_VAULT_PATH` to an authorized local vault when publishing to Obsidian.
- Set `FEISHU_APP_ID` and `FEISHU_APP_SECRET` for an authorized Feishu app when publishing to Feishu.

Keep `.env` local, grant the narrowest required permissions, and run `npm run doctor` before processing sources.
