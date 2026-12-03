# Long-form Video Agent

The [TodoMVC tour](../examples/todomvc/tour.json) follows one release checklist across six chapters.
It creates two tasks, edits a location, completes one task, switches filters, reloads the page and
clears the finished task. Each chapter links to named tests in the pinned upstream source.

## Run and resume

From the Repo2Demo root, install the recording dependencies in the [README](../README.md).
Use an empty workspace for the upstream app.

```sh
git init runs/upstream/todomvc-vanilla-js
git -C runs/upstream/todomvc-vanilla-js fetch --depth 1 https://github.com/vmj000/todomvc-vanilla-js.git acfc8a5c060dcb374371a9c23d30b9071034c927
git -C runs/upstream/todomvc-vanilla-js checkout --detach FETCH_HEAD
npm --prefix runs/upstream/todomvc-vanilla-js test
npm run series -- examples/todomvc/tour.json runs/todomvc-tour --through edit
npm run series -- examples/todomvc/tour.json runs/todomvc-tour
```

Add `--index-media` to both series commands to enable faster-whisper and OCR. Install the media
dependencies and configure `REPO2DEMO_PYTHON` and `REPO2DEMO_ASR_MODEL` as described in the README.
Without that flag, the edition still indexes the verified browser checks, screenshots and captions.
The last line of each command gives the edition directory.

```sh
python media/analyze.py query EDITION_DIRECTORY --question "Where is Publish release after reloading?"
```

Open `video.mp4` in the edition directory. `video-context.json` contains the teaching objective, named
chapter intervals, original test names and line numbers, and timestamped evidence. `captions.srt`
uses the same full-video timeline. Players that expose MP4 chapters can jump directly to named sections.
Source and revision at the top of the index resolve the test links.
The same evidence ID can recur across editions, so keep it paired with its edition.

## How chapter state and evidence stay connected

- Chapters declare prior chapters in `requires`. Before recording, the worker replays their actions
  and checks in a fresh browser, then transfers browser storage and the current URL into the
  recording session. The setup itself stays outside the footage. Tests that rely on server-side
  state need a repeatable fixture or setup flow. The included tour uses local storage.
- A shot can name an earlier observation in `recall`, such as `edit.4` for the updated location.
  The planner requires an earlier dependency and the same assertion. The current chapter checks
  it again on screen, and the edition records both evidence IDs. The example rechecks this fact
  in chapters four, five and six.
- The worker publishes a chapter only after recording and its browser assertions pass. Each
  version is content-addressed. A change to narration creates a new recording for that chapter.
  Downstream recordings are reused if their prerequisite actions and checks are unchanged.
  Changes to preceding actions or assertions invalidate dependent recordings. A new repository
  revision invalidates all recordings, since this version checks the whole repository revision.
- Media extraction runs independently per chapter. Unchanged chapters reuse the same text and
  visual evidence. Final assembly counts video frames at 25 fps and rechecks the
  combined frame count. The index maps every chapter's local cue to the new edition's timeline.
- The example uses a reviewed tour manifest. A developer or coding agent can write it from repo
  tests. Repo2Demo validates test anchors, chapter dependencies and observed states at runtime,
  while review of the meaning of free-form narration remains an author task.

The chapter workflow uses the existing Playwright and FFmpeg recorder. APVG is a reference for
stage-by-stage inspection and scene overrides. LangGraph checkpointers or Temporal durable
execution are options when several workers or interactive approvals need a shared execution
service. Remotion is an option for layouts, overlays and richer timeline transitions.
[APVG](https://github.com/TakuKobayashi/auto-product-video-generator#pipeline-and-intermediate-files) ·
[LangGraph](https://docs.langchain.com/oss/javascript/langgraph/persistence) ·
[Temporal](https://docs.temporal.io/durable-execution) ·
[Remotion](https://www.remotion.dev/docs/series)

## Verify the workflow

```sh
node scripts/check-series.mjs examples/todomvc/tour.json runs/todomvc-check
```

Set `REPO2DEMO_SERIES_MEDIA=1` for the ASR and OCR assertions. The check records two chapters,
resumes the six-chapter tour, changes one narration line, and introduces a failing browser
assertion. It verifies chapter reuse, links to earlier evidence, timeline boundaries, and reuse
of the last valid edition after the failed run.

### Recorded acceptance

On Windows the upstream logic suite passed all 60 tests. The first two chapters produced 101.08
seconds. Continuing reused both recordings and their media indexes. The six-chapter edition
decoded to 6,194 frames with audio over 247.76 seconds. Its shared index contains 23 checked
browser observations, 42 ASR segments, 23 subtitle cues and 43 OCR spans.

`edit.4` records the saved location as `Online`. The filter, reload and clear chapters rechecked
that value at roughly 147, 202 and 238 seconds and linked back to the earlier observation.
Changing one narration line rebuilt only the edit chapter and its index. A deliberately unmatchable
reload assertion failed at that chapter and retained diagnostics. Restoring the valid manifest reused
all six chapter recordings, their indexes and the previous edition.
