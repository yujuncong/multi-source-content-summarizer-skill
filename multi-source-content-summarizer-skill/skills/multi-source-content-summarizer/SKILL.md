---
name: multi-source-content-summarizer
description: Summarize authorized cloud-drive files, videos, social posts, and web pages while preserving timestamps and key screenshots, then publish the result to Obsidian or Feishu. Use for requests such as "summarize these sources," "整理这些视频和网页," "写入 Obsidian," or "发布到飞书."
---

# Multi-Source Content Summarizer

## Follow the workflow

1. Identify every source, the requested summary depth, and the Obsidian or Feishu destination.
2. Confirm the user is authorized to access each source and write to the destination. Do not bypass access controls. Read [setup instructions](references/setup.md) when credentials or local configuration are missing.
3. Call `inspect_source` for each source. Report unsupported, inaccessible, or suspicious inputs before creating work.
4. Call `create_job` with the inspected sources and requested destination. Preserve useful timestamps, source links, and key screenshots.
5. Call `get_job` until the job completes or fails. Report the job identifier and actionable failure details; never claim publication succeeded without a completed result.

## Return published results

- For Obsidian, return the created note path, attachment paths, and source references. If the write fails, return the prepared result without overwriting an existing note.
- For Feishu, return the published document link or token and source references. If publication fails, retain the prepared result and state what remains unpublished.
- Distinguish source facts from generated synthesis and keep timestamps attached to the claims they support.

## Clean up safely

- Delete only temporary downloads, OCR files, and generated screenshots owned by the current job, and only after verifying the result and attachments are durable.
- Never delete or modify original sources, unrelated vault files, existing Feishu documents, or user credentials.
- Preserve diagnostic artifacts after a failed job until the user chooses to retry or discard them.
- Redact secrets, signed URLs, cookies, and access tokens from logs and responses.
