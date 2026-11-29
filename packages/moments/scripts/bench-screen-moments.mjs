/**
 * How well do different ways of picking frames cover what was on screen?
 *
 * Renders synthetic screen recordings whose distinct states are known, encodes
 * them with ffmpeg (so compression noise is real), and compares:
 *
 *   fallback  what the CLI and desktop app do today when the rules find
 *             nothing: start, middle, 250 ms before the end
 *   uniform   evenly spaced frames, as many as `screen` used
 *   scdet     ffmpeg's scene filter, select='gt(scene,T)'
 *   screen    detectScreenMoments
 *
 * A state is covered when a chosen instant falls while it is on screen.
 *
 *   pnpm --filter @clipy/moments build
 *   node packages/moments/scripts/bench-screen-moments.mjs
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectScreenMoments } from "../dist/index.js";

const W = 1280;
const H = 720;
const FPS = 10;

/** Small seeded generator, so every run renders the same videos. */
function random(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

function rect(buf, x, y, w, h, v) {
  for (let row = Math.max(0, y); row < Math.min(H, y + h); row++) buf.fill(v, row * W + Math.max(0, x), row * W + Math.min(W, x + w));
}

/** Lines that look like text at 1280x720: words of 8x14 glyph blobs. */
function text(buf, x, y, chars, seed, ink = 30) {
  const r = random(seed);
  for (let c = 0; c < chars; c++) {
    if (r() < 0.16) continue; // a space
    for (let gy = 0; gy < 7; gy++) for (let gx = 0; gx < 4; gx++) if (r() < 0.55) rect(buf, x + c * 10 + gx * 2, y + gy * 2, 2, 2, ink);
  }
}

/** A page: header, side bar, paragraphs. Different seeds look like different pages of one app. */
function page(seed) {
  const buf = Buffer.alloc(W * H, 238);
  const r = random(seed);
  rect(buf, 0, 0, W, 56, 60);
  rect(buf, 0, 56, 220, H - 56, 215);
  for (let i = 0; i < 8; i++) text(buf, 20, 90 + i * 40, 10 + Math.floor(random(7 + i)() * 8), 100 + i);
  text(buf, 260, 90, 24 + Math.floor(r() * 30), seed * 31, 10);
  const blocks = 4 + Math.floor(r() * 8);
  for (let i = 0; i < blocks; i++) text(buf, 260, 150 + i * 34, 30 + Math.floor(r() * 60), seed * 97 + i);
  if (r() < 0.6) rect(buf, 260 + Math.floor(r() * 400), 520, 200 + Math.floor(r() * 300), 120, 120 + Math.floor(r() * 80));
  return buf;
}

const with_ = (base, draw) => {
  const buf = Buffer.from(base);
  draw(buf);
  return buf;
};

const cursor = (buf, t) => rect(buf, 300 + Math.round(350 * (1 + Math.sin(t / 900))), 200 + Math.round(150 * (1 + Math.cos(t / 1300))), 12, 19, 0);

/** A camera bubble: noise that changes every frame. */
const webcam = (buf, t) => {
  const r = random(t + 5);
  for (let y = 520; y < 690; y += 10) for (let x = 1090; x < 1260; x += 10) rect(buf, x, y, 10, 10, 60 + Math.floor(r() * 160));
};

/**
 * A scenario is a list of states in order: `seconds` on screen, `render()` for
 * its pixels, and `id` for what a viewer would call it (null: in transit, not
 * something that needs a frame). `overlay` draws on every video frame.
 */
const scenarios = {
  "slide talk": () => ({
    states: [14, 6, 31, 9, 4, 22, 7, 12, 5, 18].map((seconds, i) => ({ id: `slide${i}`, seconds, render: () => page(11 + i) })),
  }),
  "form error toast": () => {
    const form = page(40);
    const filled = with_(form, (b) => text(b, 260, 600, 40, 401));
    const error = with_(filled, (b) => {
      rect(b, 880, 80, 360, 70, 70);
      text(b, 900, 108, 30, 402, 255);
    });
    return {
      states: [
        { id: "form", seconds: 20, render: () => form },
        { id: "filled", seconds: 12, render: () => filled },
        { id: "error", seconds: 3, render: () => error },
        { id: null, seconds: 25, render: () => filled },
      ],
      overlay: cursor,
    };
  },
  "typing in an editor": () => {
    const base = page(50);
    const line = (n, chars) => with_(base, (b) => {
      for (let i = 0; i < n; i++) text(b, 260, 480 + i * 24, 60, 500 + i);
      if (chars) text(b, 260, 480 + n * 24, chars, 500 + n);
    });
    const states = [{ id: "empty", seconds: 6, render: () => base }];
    for (let n = 0; n < 4; n++) {
      for (let c = 4; c < 60; c += 4) states.push({ id: null, seconds: 0.3, render: () => line(n, c) });
      states.push({ id: `line${n}`, seconds: n === 3 ? 10 : 1.2, render: () => line(n + 1, 0) });
    }
    // Only the finished text has to be captured: it shows every line.
    for (const s of states) if (s.id && s.id !== "empty" && s.id !== "line3") s.id = null;
    return { states };
  },
  "pages with a webcam bubble": () => ({
    states: [8, 17, 5, 24, 11, 6].map((seconds, i) => ({ id: `page${i}`, seconds, render: () => page(60 + i) })),
    overlay: webcam,
  }),
  "switching between two tabs": () => ({
    states: Array.from({ length: 10 }, (_, i) => ({ id: i < 2 ? `tab${i}` : null, seconds: 6 + (i % 3) * 2, render: () => page(70 + (i % 2)) })),
  }),
  "one screen, long explanation": () => ({ states: [{ id: "only", seconds: 90, render: () => page(80) }], overlay: cursor }),
  "scroll, stop, read": () => {
    const tall = [page(90), page(91), page(92)];
    const at = (offset) => Buffer.concat(tall).subarray(offset * W, (offset + H) * W);
    const states = [{ id: "top", seconds: 10, render: () => at(0) }];
    for (let o = 40; o < H; o += 40) states.push({ id: null, seconds: 0.2, render: () => at(o) });
    states.push({ id: "middle", seconds: 12, render: () => at(H) });
    for (let o = H + 40; o < 2 * H; o += 40) states.push({ id: null, seconds: 0.2, render: () => at(o) });
    states.push({ id: "bottom", seconds: 10, render: () => at(2 * H) });
    return { states };
  },
};

/** A dark page, unlike anything above. */
function darkPage(seed) {
  const buf = Buffer.alloc(W * H, 28);
  const r = random(seed);
  rect(buf, 0, H - 32, W, 32, 90);
  for (let i = 0; i < 6 + Math.floor(r() * 14); i++) text(buf, 60 + Math.floor(r() * 4) * 40, 40 + i * 30, 15 + Math.floor(r() * 70), seed * 53 + i, 200);
  return buf;
}

const bigCursor = (buf, t) => rect(buf, 640 + Math.round(500 * Math.sin(t / 2100)), 360 + Math.round(280 * Math.sin(t / 700)), 24, 36, 255);

const spinner = (buf, t) => {
  const a = (t / 160) % (2 * Math.PI);
  rect(buf, 1200 + Math.round(20 * Math.cos(a)), 40 + Math.round(20 * Math.sin(a)), 14, 14, 250);
};

/**
 * Written after the detector's thresholds were set, and not tuned against:
 * report these separately from the scenarios above.
 */
const heldOut = {
  "dark terminal, big pointer": () => ({
    states: [11, 4, 19, 7, 15].map((seconds, i) => ({ id: `run${i}`, seconds, render: () => darkPage(200 + i) })),
    overlay: bigCursor,
  }),
  "chat messages arriving": () => {
    const base = page(210);
    const upTo = (n) => with_(base, (b) => {
      rect(b, 900, 56, 380, H - 56, 250);
      for (let i = 0; i < n; i++) text(b, 920, 90 + i * 70, 14 + (i % 3) * 9, 700 + i);
    });
    // The last message list shows every message; so does any later superset.
    return { states: [1, 2, 3, 4, 5].map((n) => ({ id: n === 5 ? "all messages" : null, seconds: n === 5 ? 15 : 4, render: () => upTo(n) })) };
  },
  "crossfading slides": () => {
    const states = [];
    for (let i = 0; i < 5; i++) {
      states.push({ id: `fade${i}`, seconds: 7, render: () => page(220 + i) });
      if (i === 4) break;
      for (let k = 1; k < 8; k++) {
        states.push({ id: null, seconds: 0.2, render: () => {
          const a = page(220 + i);
          const b = page(221 + i);
          return Buffer.from(a.map((v, p) => Math.round(v + ((b[p] - v) * k) / 8)));
        } });
      }
    }
    return { states };
  },
  "modal dialog opens and closes": () => {
    const app = page(230);
    const modal = with_(app, (b) => {
      rect(b, 390, 220, 500, 260, 255);
      for (let i = 0; i < 4; i++) text(b, 420, 250 + i * 40, 40, 800 + i);
    });
    return {
      states: [
        { id: "app", seconds: 14, render: () => app },
        { id: "modal", seconds: 2.5, render: () => modal },
        { id: null, seconds: 20, render: () => app },
      ],
      overlay: spinner,
    };
  },
  "one checkbox ticked": () => {
    const form = page(240);
    const ticked = with_(form, (b) => rect(b, 1100, 200, 18, 18, 20));
    return { states: [{ id: "before", seconds: 12, render: () => form }, { id: "ticked", seconds: 12, render: () => ticked }] };
  },
  "error shown for half a second": () => {
    const app = page(250);
    const flash = with_(app, (b) => rect(b, 400, 80, 480, 60, 40));
    return {
      states: [
        { id: "app", seconds: 10, render: () => app },
        { id: "flash", seconds: 0.5, render: () => flash },
        { id: null, seconds: 10, render: () => app },
      ],
    };
  },
};

async function render({ states, overlay }, path) {
  const child = spawn(
    "ffmpeg",
    ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-r", String(FPS), "-i", "pipe:0", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p", path],
    { stdio: ["pipe", "ignore", "inherit"] },
  );
  const exited = once(child, "close");
  const spans = [];
  let frame = 0;
  for (const state of states) {
    const base = state.render();
    const frames = Math.round(state.seconds * FPS);
    if (state.id) spans.push({ id: state.id, from: (frame / FPS) * 1000, to: ((frame + frames) / FPS) * 1000 });
    for (let i = 0; i < frames; i++, frame++) {
      const pixels = overlay ? with_(base, (b) => overlay(b, (frame / FPS) * 1000)) : base;
      if (!child.stdin.write(pixels)) await once(child.stdin, "drain");
    }
  }
  child.stdin.end();
  const [code] = await exited;
  if (code !== 0) throw new Error(`ffmpeg could not encode (exit ${code})`);
  return { spans, durationMs: (frame / FPS) * 1000 };
}

function sceneFilter(path, threshold) {
  const out = spawnSync("ffmpeg", ["-hide_banner", "-i", path, "-vf", `select='eq(n,0)+gt(scene,${threshold})',showinfo`, "-f", "null", "-"], { encoding: "utf8", maxBuffer: 1 << 26 });
  return [...out.stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]) * 1000);
}

function coverage(times, spans) {
  const covered = new Set(spans.filter((s) => times.some((t) => t >= s.from && t < s.to)).map((s) => s.id));
  return { covered: covered.size, frames: times.length };
}

execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
const dir = mkdtempSync(join(tmpdir(), "clipy-bench-"));
const methods = ["fallback", "uniform", "scdet 0.1", "scdet 0.01", "screen"];

async function table(title, set) {
  const totals = Object.fromEntries(methods.map((m) => [m, { covered: 0, frames: 0 }]));
  let states = 0;
  let videoMs = 0;
  let screenWallMs = 0;
  console.log(`\n### ${title}\n`);
  console.log(`| Recording | ${methods.join(" | ")} |`);
  console.log(`|---|${methods.map(() => "---").join("|")}|`);
  for (const [name, build] of Object.entries(set)) {
    const path = join(dir, "take.mp4");
    const { spans, durationMs } = await render(build(), path);
    const began = performance.now();
    const screen = (await detectScreenMoments(path)).map((m) => m.frame_at_ms);
    screenWallMs += performance.now() - began;
    videoMs += durationMs;
    const picks = {
      fallback: [0, Math.floor(durationMs / 2), durationMs - 250],
      uniform: screen.map((_, i) => ((i + 0.5) * durationMs) / screen.length),
      "scdet 0.1": sceneFilter(path, 0.1),
      "scdet 0.01": sceneFilter(path, 0.01),
      screen,
    };
    const count = new Set(spans.map((s) => s.id)).size;
    states += count;
    const cells = methods.map((m) => {
      const c = coverage(picks[m], spans);
      totals[m].covered += c.covered;
      totals[m].frames += c.frames;
      return `${c.covered}/${count} in ${c.frames}`;
    });
    console.log(`| ${name} | ${cells.join(" | ")} |`);
  }
  console.log(`| **Total** | ${methods.map((m) => `**${totals[m].covered}/${states}** in ${totals[m].frames}`).join(" | ")} |`);
  console.log(`\nscreen examined ${(videoMs / 1000).toFixed(0)} s of 720p video in ${(screenWallMs / 1000).toFixed(1)} s.`);
}

try {
  console.log(`"3/4 in 5" = 3 of 4 states covered using 5 frames.`);
  await table("Scenarios the thresholds were set on", scenarios);
  await table("Held out", heldOut);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
