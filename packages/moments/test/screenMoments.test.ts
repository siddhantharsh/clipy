import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectScreenMoments, FRAME_HEIGHT, FRAME_WIDTH, planMomentsForVideo, ScreenChangeDetector, type LocalMomentInput } from "../src/index.js";

const FPS = 4;

type Draw = (frame: Uint8Array, index: number) => void;

function fill(frame: Uint8Array, x: number, y: number, w: number, h: number, value: number): void {
  for (let row = y; row < y + h; row++) frame.fill(value, row * FRAME_WIDTH + x, row * FRAME_WIDTH + x + w);
}

const blank: Draw = () => {};
/** A page is told apart by where its block sits. */
const page = (n: number): Draw => (f) => fill(f, 20 + n * 60, 30, 50, 80, 40);
const both = (...draws: Draw[]): Draw => (f, i) => draws.forEach((d) => d(f, i));

/** Run the detector over steps of [seconds on screen, what it shows]. */
function detect(steps: [number, Draw][], maxMoments?: number) {
  const detector = new ScreenChangeDetector(FPS);
  let index = 0;
  for (const [seconds, draw] of steps) {
    for (let i = 0; i < seconds * FPS; i++, index++) {
      const frame = new Uint8Array(FRAME_WIDTH * FRAME_HEIGHT).fill(230);
      draw(frame, index);
      detector.push(frame);
    }
  }
  return detector.finish(maxMoments);
}

/** The step of `seconds` boundaries each moment's frame falls in. */
function stepsHit(moments: { frame_at_ms: number }[], seconds: number[]): number[] {
  return moments.map((m) => {
    let end = 0;
    return seconds.findIndex((s) => m.frame_at_ms < (end += s * 1000));
  });
}

describe("ScreenChangeDetector", () => {
  it("takes one frame of a screen that never changes", () => {
    expect(detect([[60, page(0)]])).toEqual([{ timestamp_ms: 0, frame_at_ms: 0, reason: "First screen of the recording.", source: "screen" }]);
  });

  it("takes each new screen once, after it holds still", () => {
    const moments = detect([[5, page(0)], [5, page(1)], [5, page(2)]]);
    expect(stepsHit(moments, [5, 5, 5])).toEqual([0, 1, 2]);
    expect(moments[1].timestamp_ms).toBe(5000);
    expect(moments[1].frame_at_ms).toBeGreaterThanOrEqual(5750);
    expect(moments[1].reason).toMatch(/^Screen changed in .+% of pixels\)\.$/);
  });

  it("does not take a screen again when the recording returns to it", () => {
    expect(detect([[5, page(0)], [5, page(1)], [5, page(0)], [5, page(1)]])).toHaveLength(2);
  });

  it("ignores a moving pointer", () => {
    const pointer: Draw = (f, i) => fill(f, 20 + ((i * 7) % 250), 40 + ((i * 3) % 100), 3, 5, 0);
    expect(detect([[30, both(page(0), pointer)]])).toHaveLength(1);
  });

  it("catches a short toast while the pointer keeps moving", () => {
    const pointer: Draw = (f, i) => fill(f, 20 + ((i * 7) % 250), 140 + ((i * 3) % 30), 3, 5, 0);
    const toast: Draw = (f) => fill(f, 220, 10, 90, 18, 70);
    const moments = detect([[8, both(page(0), pointer)], [3, both(page(0), toast, pointer)], [8, both(page(0), pointer)]]);
    expect(stepsHit(moments, [8, 3, 8])).toEqual([0, 1]);
  });

  it("is not blocked by a part that never stops moving", () => {
    const webcam: Draw = (f, i) => fill(f, 270, 140, 40, 30, (i * 83) % 256);
    const moments = detect([[10, both(page(0), webcam)], [10, both(page(1), webcam)], [10, both(page(2), webcam)]]);
    expect(stepsHit(moments, [10, 10, 10])).toEqual([0, 1, 2]);
  });

  it("keeps only the fullest frame while a screen is being added to", () => {
    const lines = (n: number): Draw => (f) => {
      for (let i = 0; i < n; i++) fill(f, 20, 120 + i * 12, 120, 6, 30);
    };
    const moments = detect([[4, page(0)], [2, both(page(0), lines(1))], [2, both(page(0), lines(2))], [4, both(page(0), lines(3))]]);
    expect(stepsHit(moments, [4, 2, 2, 4])).toEqual([0, 3]);
  });

  it("does not treat changing subtitles as new screens", () => {
    const subtitle = (width: number): Draw => (f) => fill(f, 160 - width / 2, 156, width, 12, 20);
    const moments = detect([[4, page(0)], [3, both(page(0), subtitle(100))], [3, both(page(0), subtitle(160))], [3, both(page(0), subtitle(60))], [4, page(1)]]);
    expect(stepsHit(moments, [4, 3, 3, 3, 4])).toEqual([0, 4]);
  });

  it("keeps a single change near the bottom, which may be a toast", () => {
    const toast: Draw = (f) => fill(f, 110, 156, 100, 12, 20);
    expect(detect([[4, page(0)], [4, both(page(0), toast)]])).toHaveLength(2);
  });

  it("lists frames in time order after returning to a screen and adding to it", () => {
    const extra: Draw = (f) => fill(f, 200, 130, 80, 20, 30);
    const moments = detect([[4, page(0)], [3, page(1)], [3, page(2)], [3, page(1)], [4, both(page(1), extra)]]);
    const times = moments.map((m) => m.frame_at_ms);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(stepsHit(moments, [4, 3, 3, 3, 4])).toEqual([0, 1, 2, 4]);
  });

  it("samples content that never holds still", () => {
    // Fresh noise in every frame, like a playing film.
    const video: Draw = (f, i) => {
      let s = i + 1;
      for (let p = 0; p < f.length; p++) {
        s = (Math.imul(s, 48271) >>> 0) % 2147483647;
        f[p] = s & 255;
      }
    };
    expect(detect([[65, video]]).length).toBeGreaterThanOrEqual(3);
  });

  it("stays within maxMoments, keeping the first screen and the longest-lived changes", () => {
    const moments = detect([[3, page(0)], [30, page(1)], [2, page(2)], [30, page(3)]], 3);
    expect(stepsHit(moments, [3, 30, 2, 30])).toEqual([0, 1, 3]);
  });

  it("refuses wrong input", () => {
    expect(() => new ScreenChangeDetector(0)).toThrow("fps must be positive");
    expect(() => new ScreenChangeDetector(FPS).push(new Uint8Array(10))).toThrow("a frame is");
    expect(() => new ScreenChangeDetector(FPS).finish(0)).toThrow("maxMoments");
    expect(new ScreenChangeDetector(FPS).finish()).toEqual([]);
    expect(detect([[1, blank]])).toHaveLength(1);
  });
});

const ffmpeg = process.env.CLIPY_FFMPEG || "ffmpeg";
const hasFfmpeg = spawnSync(ffmpeg, ["-version"]).status === 0;

const input = (over: Partial<LocalMomentInput> = {}): LocalMomentInput => ({
  durationMs: 12_000,
  transcript: [],
  interactions: [],
  clickElements: [],
  interactionSelection: "bounded sample; full stream retained locally",
  ...over,
});

describe.skipIf(!hasFfmpeg)("screen moments from a video file", () => {
  let dir: string;
  let video: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "clipy-screen-"));
    video = join(dir, "take:one.mp4");
    // 4 s each of white, a page with a box, and black.
    const run = spawnSync(
      ffmpeg,
      ["-v", "error", "-y", "-f", "lavfi", "-i", "color=white:s=640x360:r=10:d=12", "-vf",
        "drawbox=x=100:y=80:w=300:h=180:color=black:t=fill:enable='between(t,4,7.99)',drawbox=w=iw:h=ih:color=black:t=fill:enable='gte(t,8)'",
        "-pix_fmt", "yuv420p", `file:${video}`],
      { encoding: "utf8" },
    );
    expect(run.status, run.stderr).toBe(0);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("finds the screens", async () => {
    const moments = await detectScreenMoments(video);
    expect(stepsHit(moments, [4, 4, 4])).toEqual([0, 1, 2]);
  });

  it("fills a plan that has no moments", async () => {
    const result = await planMomentsForVideo(input(), video);
    expect(result.plan.moments).toEqual([]);
    expect(result.screenMoments).toHaveLength(3);
    expect(result.screenError).toBeUndefined();
  });

  it("stays out of a plan that has moments", async () => {
    const result = await planMomentsForVideo(
      input({ interactions: [{ kind: "down", time_ms: 1000, x: 10, y: 10, button: 0 }, { kind: "up", time_ms: 1080, x: 10, y: 10, button: 0 }] }),
      video,
    );
    expect(result.plan.moments.length).toBeGreaterThan(0);
    expect(result.screenMoments).toEqual([]);
  });

  it("keeps every moment inside the stated duration", async () => {
    const result = await planMomentsForVideo(input({ durationMs: 5000 }), video);
    expect(result.screenMoments.every((m) => m.timestamp_ms < 5000 && m.frame_at_ms < 5000)).toBe(true);
  });

  it("still returns the plan when the video cannot be read", async () => {
    const broken = join(dir, "broken.mp4");
    writeFileSync(broken, "not a video");
    const result = await planMomentsForVideo(input(), broken);
    expect(result.planner).toBe("rules");
    expect(result.screenError).toMatch(/no video frames/);
  });

  it("rejects a bad maxMoments instead of crashing after decoding", async () => {
    await expect(detectScreenMoments(video, { maxMoments: 0 })).rejects.toThrow("maxMoments");
  });

  it("says so when ffmpeg is missing", async () => {
    await expect(detectScreenMoments(video, { ffmpegPath: join(dir, "nope") })).rejects.toThrow("ffmpeg was not found");
  });

  it("stops when aborted", async () => {
    await expect(detectScreenMoments(video, { signal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
  });
});
