# Repo2Demo

Repo2Demo turns a supported local Web application and a feature goal into a narrated walkthrough with browser evidence. It extends [demovie](https://github.com/enszrlu/demovie) by translating a replay plan into a capture flow and recording the same flow as live browser actions with step checks.

The included Config Studio application demonstrates saving a timeout or retry count and verifying it after a reload.

[Watch the timeout tutorial](https://github.com/hongshi1/repo2demo/releases/download/v0.1.0/tutorial.mp4) · [Download the replay artifacts](https://github.com/hongshi1/repo2demo/releases/download/v0.1.0/Repo2Demo-demo-artifacts.zip)

![Frame from the recorded tutorial after the Save settings click](examples/tutorial-preview.png)

## Run

Requirements: Java 21, Maven 3.9+, Node 22.18+ or 24, and FFmpeg with libx264 and libass. Set `FFMPEG_BIN` if FFmpeg is outside PATH. On Windows the narration uses an installed System.Speech voice. On Linux and macOS install `espeak-ng` for narration. Set `REPO2DEMO_CAPTIONS_ONLY=1` for a silent video with captions.

```sh
npm ci
node node_modules/playwright/cli.js install --only-shell chromium
node node_modules/playwright-core/cli.js install --only-shell chromium
npm run build
mvn -f backend/pom.xml package
java -jar backend/target/repo2demo-0.1.0.jar
```

Run the commands from the repository root. Open http://127.0.0.1:8080, enter a timeout or retry goal, and start the demo. To run just the Node worker, use:

```sh
node worker/run.mjs demo.config.json "Set the request timeout" runs/manual
```

Use a fresh output directory for each CLI run. On Linux, install Chromium's shared libraries with Playwright's `install --with-deps chromium` option when needed.

## How it works

1. The planner maps the goal to a scenario in `demo.config.json` and saves its actions, expected outcomes and narration as a replay plan.
2. A local worker starts the configured Node app on a loopback port and checks its readiness. It runs a generated demovie flow to capture real interface states and element maps.
3. A fresh browser session replays the plan. It verifies visible text or field values after each action. Cursor movement and the click ripple follow the same coordinates as the real browser input. Failed step checks stop the export.
4. FFmpeg combines the browser recording, timed narration and subtitles. Spring Boot manages the job queue and artifact endpoints. Vue displays progress, evidence and the rendered video.

For custom local projects, set `REPO2DEMO_CONFIG` to a config path or pass the file to the CLI. The config identifies a trusted .mjs entry that accepts a port argument, a health endpoint and supported scenarios. For your own app, use reproducible demo data because demovie captures and browser recording are separate passes. Use an independent test workspace for each run if the application writes server-side state.

This version routes goals to configured scenarios. Its supported inputs are trusted local Node repositories with an explicit entry, plus the browser actions and checks in the example config.

## Artifacts

Each successful run includes the replay plan, launch manifest, demovie flow and captures, browser trace, per-step screenshot evidence, raw WebM, final MP4, captions and verification report. Spring Boot serves the most useful artifacts directly from the run page.

The launch manifest records the entry script hash and the current Git revision when available. The video demonstrates the observed scenario and its configured checks.

## Analyze an existing tutorial

Install the local media dependencies with `python -m pip install -r media/requirements.txt`. Set
`REPO2DEMO_PYTHON` if the server should use another Python environment. Select **分析视频** in the
workbench, choose an MP4 and optionally an SRT. Uploads use resumable, SHA-256 verified 4 MiB chunks.
The worker runs faster-whisper ASR and RapidOCR concurrently and stores their checkpoints separately.
The resulting VideoContext aligns speech, OCR and subtitle evidence by timestamp.

Set `REPO2DEMO_EMBED_MODEL` to a Sentence Transformers model ID or a local snapshot path after installing
`media/requirements-embedding.txt` to combine BM25 with learned embeddings. The default also supports local keyword
retrieval with a hashed lexical vector. The evidence panel returns verified source excerpts with timestamps
and an optional source image. ASR downloads its model on first use unless `REPO2DEMO_ASR_MODEL` points to a
cache or compatible model directory.

For Redis-backed chunk receipts and a shared upload/query rate limit, start a local Redis service and set
`REPO2DEMO_REDIS_URL` to its Redisson address, such as `redis://127.0.0.1:6379`. The rate limiter uses
server time to refill tokens. With Redis configured, unavailable admission returns HTTP 503.

Run the media API acceptance script with `python scripts/check-video-analysis.py VIDEO.mp4 CAPTIONS.srt`
against a running server using the released timeout tutorial. See [the capability checklist](docs/video-agent-scope.md)
for the current state of the Video Agent extension.

## Development

```sh
npm test
npm run build
mvn -f backend/pom.xml package
```

Repo2Demo uses the MIT-licensed demovie package, with attribution to its authors. Application orchestration, recording, evidence checks and the example application are maintained here.

The v0.1.0 demo was tested on Windows through the Vue workbench for the timeout scenario and through the CLI for the retry scenario. An intentionally incorrect expected value stopped the run before MP4 export.
