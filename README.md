# Repo2Demo

Repo2Demo records narrated walkthroughs of supported local web applications and analyzes existing software tutorials with timestamped evidence. Its recording workflow extends [demovie](https://github.com/enszrlu/demovie) by capturing real browser actions and validating each step.

The included Config Studio application demonstrates saving a timeout or retry count and verifying it after a reload.

The [Video Agent data flow](docs/video-dataflow.md) traces a recording from goal planning through
browser verification, indexing, source-grounded answers and revisioned video editing.

For a multi-chapter recording with resumable scenes, traceable callbacks and an index across the
whole tutorial, see the [long-form workflow](docs/long-form.md). The example runs against the
upstream Vanilla TodoMVC application and maps its chapters to upstream browser tests.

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
java -jar backend/target/repo2demo-0.2.0.jar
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
For a tutorial produced in the recording tab, choose **分析这段教程**. Spring sends the verified
recording and captions directly to the same indexing pipeline. Reopening a recording reuses its
analysis ID. The video status lists associated recording IDs as `recordingIds`.
The worker runs faster-whisper ASR and scene-filtered keyframe OCR concurrently, with separate checkpoints.
VideoContext aligns speech, OCR and subtitles, and organizes the evidence into one-minute chapters.

Set `REPO2DEMO_EMBED_MODEL` to a Sentence Transformers model ID or a local snapshot path after installing
`media/requirements-embedding.txt` to combine BM25 with learned embeddings. The default also supports local keyword
retrieval with a hashed lexical vector. Queries route to chapter summaries or evidence retrieval. When
matching speech has no corresponding indexed visuals, the executor checks for relevant OCR near the
speech, then runs OCR on up to three targeted frames as needed. The panel links returned passages to their
time and source. ASR defaults to the multilingual Whisper tiny model. Use `REPO2DEMO_ASR_MODEL` to override it.

For Redis-backed chunk receipts and a shared upload/query rate limit, start a local Redis service and set
`REPO2DEMO_REDIS_URL` to its Redisson address, such as `redis://127.0.0.1:6379`. The rate limiter uses
server time to refill tokens. With Redis configured, unavailable admission returns HTTP 503.

Run the media API acceptance script with `python scripts/check-video-analysis.py VIDEO.mp4 CAPTIONS.srt`
against a running server using the released timeout tutorial. The
[acceptance notes](docs/video-agent-scope.md) describe the fixtures and show which paths were exercised.

### Cut a tutorial from its evidence

After indexing finishes, open **分析视频** and search for a step such as “request timeout”. Add the
matching passages to the timeline, or filter the catalog by speech, subtitle or on-screen text.
Use **定位片段** to review the source, edit the time bounds, and move clips into playback order.
Save the draft and select **导出成片** to preview or download the MP4 and its JSON evidence manifest.
**打开上次分析的视频** restores the last indexed video in this browser.

Each video has one shared draft with a revision number. Saving checks the previous revision so two
open tabs cannot overwrite each other's work. Each clip must overlap its indexed evidence. The editor
accepts up to 24 clips and 300 seconds of source material per draft. Export uses the saved order and
keeps the source audio when present. The manifest lists the source and output time ranges in seconds,
the evidence ID and its original text for every clip. Output times follow the 25 fps frame clock.
Published exports have revision-specific URLs and remain available after the draft changes.

The [7.92-second edit](examples/evidence-cut/highlights.mp4) shows the recorded Save action and
the subsequent confirmation. Its [manifest](examples/evidence-cut/manifest.json) maps both clips
back to their original speech and timestamps.

| Method | Path (relative to `/api/video/{id}`) | Request or response |
| --- | --- | --- |
| GET | `/cut` | Current revision, ordered clips, indexed evidence and source duration |
| PUT | `/cut` | Send `{"revision":0,"clips":[{"evidenceId":"E0001","start":0.2,"end":1.5}]}` using times and an ID from the current index |
| POST | `/cut/export` | Send the saved `revision`; receive the MP4 and manifest URLs |
| GET | `/cut/exports/{revision}/video.mp4`, `/cut/exports/{revision}/manifest.json` | Download a completed revision; the MP4 supports HTTP range requests |

HTTP 409 indicates a stale revision, a conflicting in-flight edit/render, or an index/draft that is
not ready. HTTP 429 means both render slots in the serving JVM are busy. Drafts and exports live in
the video's shared media directory. Run deployments on a filesystem that supports file locks and
atomic renames.

### Run an independent video worker

The default run command works on one machine without infrastructure. To separate the web API and video
worker, start the services in `compose.video.yml`. Set `REPO2DEMO_MYSQL_ROOT_PASSWORD`,
`REPO2DEMO_MYSQL_PASSWORD` and `REPO2DEMO_MINIO_PASSWORD` in the environment or an ignored `.env` file first.

~~~sh
docker compose -f compose.video.yml up -d
docker compose -f compose.video.yml exec broker sh mqadmin updateTopic \
  -n nameserver:9876 -b 127.0.0.1:10911 -t REPO2DEMO_VIDEO_INDEX
~~~

Set these variables in both Java processes:

| Variable | Local value |
| --- | --- |
| `REPO2DEMO_ROCKETMQ_NAMESRV` | `127.0.0.1:9876` |
| `REPO2DEMO_REDIS_URL` | `redis://127.0.0.1:18764` |
| `REPO2DEMO_MYSQL_URL` | `jdbc:mysql://127.0.0.1:18765/repo2demo?sslMode=DISABLED&allowPublicKeyRetrieval=true` |
| `REPO2DEMO_MYSQL_USER` | `repo2demo` |
| `REPO2DEMO_MYSQL_PASSWORD` | The MySQL application password above |
| `REPO2DEMO_MEDIA_ROOT` | An absolute directory shared by the web API and the worker |
| `REPO2DEMO_MINIO_URL` | `http://127.0.0.1:18766` (optional) |
| `REPO2DEMO_MINIO_USER` | `repo2demo` when using the local MinIO service |
| `REPO2DEMO_MINIO_PASSWORD` | The MinIO password above |

Start one Java process with `REPO2DEMO_VIDEO_ROLE=web` and the same JAR command as before. Start the other
with `REPO2DEMO_VIDEO_ROLE=worker` and add `--spring.main.web-application-type=none` to the command. In this
mode MySQL tracks task state, workers use Redisson locks, and the processing result is committed before
the RocketMQ delivery is acknowledged. Configure MinIO to archive the source and index artifacts.

For optional natural-language claims, set `REPO2DEMO_MODEL_URL` to an OpenAI-compatible base URL, along
with `REPO2DEMO_MODEL_NAME` and `REPO2DEMO_MODEL_KEY`. LangChain4j drafts claims from retrieved excerpts,
runs a separate review call and validates returned citation IDs. The query sends the selected excerpts
to the configured model endpoint. Retries consume the Redis model-call budget when Redis is configured.
Use `scripts/mock-claim-provider.py` for an offline protocol check with injected HTTP 429 and 503 responses.

## Development

```sh
npm test
npm run build
mvn -f backend/pom.xml package
```

Run `python -m unittest discover -s media/tests -v` with NumPy, OpenCV and imageio-ffmpeg installed.
After building the Vue client and installing Playwright Chromium, run
`node scripts/check-cut-editor.mjs` to exercise editing, two-tab conflicts and export retries in a
browser. To verify the real API, run the following against a local server with media engines installed:

```sh
python scripts/check-video-analysis.py tutorial.mp4 captions.srt --check-cut
```

Use the released timeout tutorial or record the included timeout scenario. The script creates a
fresh test upload, verifies chunk integrity, queries its ASR/OCR/subtitle index, exercises concurrent
edits, downloads two export revisions and decodes their frames. When the server uses
`scripts/mock-claim-provider.py`, add `--check-model-fixture` to check the supported claim and its
citations. The **Verify** GitHub Actions workflow runs the offline regression suite on changes. Its
manual dispatch also records and analyzes a fresh walkthrough before running the API acceptance.
Run `python scripts/check-recording-analysis.py` against the running server to verify the
recording-to-analysis handoff locally. It recalculates the content ID from the original recording,
checks the two-way link and validates a query's citations and execution trace.

Repo2Demo uses the MIT-licensed demovie package, with attribution to its authors. Application orchestration, recording, evidence checks and the example application are maintained here.

The v0.1.0 demo was tested on Windows through the Vue workbench for the timeout scenario and through the CLI for the retry scenario. An intentionally incorrect expected value stopped the run before MP4 export.
