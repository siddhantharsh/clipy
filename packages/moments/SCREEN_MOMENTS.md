# Screen moments

Picks the screens of a video worth a screenshot from the picture alone. It
runs on your machine with ffmpeg: no model, no key, no new dependency.

## The problem

The rules planner reads gestures, clicks, pointer rests and speech. A video
that has none of these, such as an imported file with no model configured,
gets no moments. The app then falls back to three overview samples: the start,
the middle and 250 ms before the end (`overview_moments` in
`desktop/src-tauri/src/local/mod.rs`). A ten-slide talk gets three
screenshots.

## Use

```ts
import { detectScreenMoments, planMomentsForVideo } from "@clipy/moments";

const screens = await detectScreenMoments("demo.mp4", { maxMoments: 24 });

// planMoments, plus screens when the plan has no moments of its own.
const { plan, screenMoments, screenError } = await planMomentsForVideo(input, "demo.mp4");
```

Or from the repository root:

```bash
pnpm build
node examples/screen-moments.mjs demo.mp4 out/
```

## How it works

ffmpeg decodes four frames a second to 320x180 grayscale on a pipe.

| Rule | Why |
|---|---|
| A screen is taken after it holds still for 750 ms | Keeps frames out of scrolls and most transitions |
| Parts that move in most of the last 6 s are ignored | A webcam bubble or spinner would otherwise never let the screen settle |
| Up to two small compact changes are ignored | That is a pointer: where it was and where it is |
| A screen seen before is not taken again | Switching tabs back and forth costs nothing |
| A small change that only adds replaces the previous frame | Typing ends as one frame with all the text |
| Centred changes near the bottom, three or more times, are subtitles | Burned-in captions are not new screens |
| Over the limit, the newest-looking and longest-lived screens win | The first screen is always kept |

## Measured

`node packages/moments/scripts/bench-screen-moments.mjs` (after `pnpm build`)
renders synthetic recordings with known states and counts how many have a
frame. `fallback` is today's three samples, `uniform` is evenly spaced frames
as many as `screen` used, `scdet` is ffmpeg's `select='gt(scene,T)'`.

| Set | fallback | uniform | scdet 0.1 | scdet 0.01 | screen |
|---|---|---|---|---|---|
| 7 recordings the thresholds were set on | 15/27 in 21 frames | 20/27 in 28 | 12/27 in 46 | 25/27 in 74 | **27/27 in 28** |
| 6 recordings written afterwards | 12/17 in 18 | 14/17 in 19 | 5/17 in 6 | 11/17 in 15 | **15/17 in 19** |

Read the second row, and read it with care: the margin over evenly spaced
frames there is one state, the recordings are synthetic, and the same author
wrote them and the detector. Fixes made later (subtitles, merging) came from
real footage and unit tests, and did not change either row.

It was also checked by eye on two landscape screencasts from Wikimedia
Commons (about three minutes each). Both filled the 24-frame limit, mostly
with distinct states, against three frames from the fallback. Some
near-duplicates remain, mainly while a form is filled in field by field, and
one frame landed mid-fade. There is no ground truth for these two, so there is
no score.

## What it misses

- A change as small as one ticked checkbox: it looks like a pointer.
- Anything on screen for under about a second.
- A change of colour that leaves brightness the same (frames are grayscale).
- In a video with subtitles, a toast or input that is also centred in the
  bottom quarter.
- Portrait video is untested.
- It says where the picture changed, not what it means.

## Not wired up yet

The published CLI (a separate repository) and the desktop app (Rust) still use
the three overview samples. `planMomentsForVideo` is the place to call from
the TypeScript side; the desktop app would need a port of `detect.ts`.
