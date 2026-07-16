# Test fixtures

The end-to-end suite generates its 20-second video at runtime with FFmpeg. It contains four solid-color slides, locally rendered captions, and silent audio. No downloaded, copyrighted, or externally hosted media is stored in this repository. AI transcription and summarization are deterministic local doubles and never make network requests.

If `ffmpeg` or `ffprobe` is unavailable, the synthetic-video tests report a capability skip. CI installs both tools and therefore runs the E2E tests on every supported operating system.
