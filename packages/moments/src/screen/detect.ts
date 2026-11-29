/**
 * Which screens of a recording are worth a screenshot, judged from the pixels
 * alone. For a video with no pointer sidecar and no model (an imported file,
 * a phone capture, a meeting recording) this is the only visual evidence.
 *
 * Pure and streaming: feed small grayscale frames in order, then finish().
 *
 * - A screen is taken once it holds still, which keeps frames out of scrolls
 *   and most transitions.
 * - Parts that never stop moving (a webcam bubble, a spinner) are left out of
 *   the comparison, so they neither block stillness nor count as news.
 * - A screen already taken is not taken again when the recording returns to it.
 * - A screen that only adds to the one just taken (typing, a list filling in)
 *   replaces it; one that removes something (a toast closing) does not.
 * - Burned-in subtitles are not new screens.
 */

export const FRAME_WIDTH = 320;
export const FRAME_HEIGHT = 180;
const PIXELS = FRAME_WIDTH * FRAME_HEIGHT;

const TILE = 20;
const TILES_X = FRAME_WIDTH / TILE;
const TILES_Y = FRAME_HEIGHT / TILE;
const TILES = TILES_X * TILES_Y;

/** Grey levels a pixel must move by to count: above compression noise. */
const PIXEL_DELTA = 24;
/** Changed pixels (pointer aside) that make a new screen. */
const MIN_CHANGED = 40;
/** How long a screen must hold still before it is taken. */
const SETTLE_MS = 750;
/** The window over which a tile is judged to be always moving. */
const BUSY_WINDOW_MS = 6000;
/** Share of that window a tile must move in to be left out. */
const BUSY_SHARE = 0.6;
/** Changed pixels between two frames for a tile to count as having moved. */
const TILE_MOVED = 4;
/** An additive change this soon after the last take replaces it. */
const MERGE_MS = 10_000;
/** ...and only a change smaller than this share of the frame; more is a new screen. */
const MERGE_MAX_SHARE = 0.1;
/** Content that never holds still (a playing video) is sampled this often. */
const MOVING_SAMPLE_MS = 20_000;
/** Candidates held in memory before the weakest is dropped (about 23 MB). */
const MAX_CANDIDATES = 400;

/** Subtitles sit below this row, centred within this many pixels... */
const CAPTION_TOP = Math.round(FRAME_HEIGHT * 0.75);
const CAPTION_OFF_CENTRE = FRAME_WIDTH * 0.08;
/** ...and change again and again. A single change there may be a toast. */
const CAPTION_REPEATS = 3;

export const DEFAULT_MAX_SCREEN_MOMENTS = 24;

export interface ScreenMoment {
  /** When this screen appeared. */
  timestamp_ms: number;
  /** The instant to screenshot: by then the screen has held still (except while content never does). */
  frame_at_ms: number;
  reason: string;
  source: "screen";
}

interface Candidate {
  pixels: Uint8Array;
  /** Tiles left out when this screen was taken. */
  masked: Uint8Array;
  /** The screen before this change, to tell an addition from a replacement. */
  before: Uint8Array | null;
  appearedMs: number;
  frameMs: number;
  /** Share of the frame that changed, 0..1. */
  novelty: number;
  /** How long it stayed on screen; set when the next change settles. */
  dwellMs: number;
  where: string;
}

const NO_MASK = new Uint8Array(TILES);

const tileOf = (i: number) => Math.floor(Math.floor(i / FRAME_WIDTH) / TILE) * TILES_X + Math.floor((i % FRAME_WIDTH) / TILE);
const TILE_INDEX = Uint16Array.from({ length: PIXELS }, (_, i) => tileOf(i));

const CELL = 4;
const CELLS_X = FRAME_WIDTH / CELL;
const CELLS_Y = FRAME_HEIGHT / CELL;
/** The widest and tallest, in cells, a patch can be and still be the pointer. */
const POINTER_CELLS = 5;
const CELL_INDEX = Uint16Array.from({ length: PIXELS }, (_, i) => Math.floor(Math.floor(i / FRAME_WIDTH) / CELL) * CELLS_X + Math.floor((i % FRAME_WIDTH) / CELL));

const differs = (a: Uint8Array, b: Uint8Array, i: number) => Math.abs(a[i] - b[i]) > PIXEL_DELTA;

/** Changed pixels per cell, reused between calls (the detector is synchronous). */
const cells = new Uint16Array(CELLS_X * CELLS_Y);

/**
 * Changed pixels in the pointer: when no more than two patches are small and
 * compact (where it was and where it is now), what they hold. Wider changes,
 * such as a typed word or a toast, are not compact.
 */
function pointerPixels(): number {
  let patches = 0;
  let pixels = 0;
  for (let start = 0; start < cells.length; start++) {
    if (cells[start] === 0) continue;
    const stack = [start];
    let count = cells[start];
    cells[start] = 0;
    let minX = CELLS_X, maxX = 0, minY = CELLS_Y, maxY = 0;
    while (stack.length > 0) {
      const cell = stack.pop()!;
      const x = cell % CELLS_X;
      const y = Math.floor(cell / CELLS_X);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      for (let ny = Math.max(0, y - 1); ny <= Math.min(CELLS_Y - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(CELLS_X - 1, x + 1); nx++) {
          const next = ny * CELLS_X + nx;
          if (cells[next] === 0) continue;
          count += cells[next];
          cells[next] = 0;
          stack.push(next);
        }
      }
    }
    if (maxX - minX < POINTER_CELLS && maxY - minY < POINTER_CELLS) {
      patches++;
      pixels += count;
    }
  }
  return patches <= 2 ? pixels : 0;
}

/** Changed pixels outside the masked tiles and the pointer, optionally tallied per tile. */
function changed(a: Uint8Array, b: Uint8Array, masked: Uint8Array, perTile?: Uint32Array): number {
  let count = 0;
  cells.fill(0);
  for (let i = 0; i < PIXELS; i++) {
    if (!differs(a, b, i) || masked[TILE_INDEX[i]]) continue;
    count++;
    cells[CELL_INDEX[i]]++;
    if (perTile) perTile[TILE_INDEX[i]]++;
  }
  return count === 0 ? 0 : count - pointerPixels();
}

const union = (a: Uint8Array, b: Uint8Array) => a.map((v, i) => v | b[i]);

/**
 * Whether `next` still shows what `last` added to `before`: at least 90% of
 * the pixels that changed then are the same now.
 */
function keepsAddition(before: Uint8Array, last: Uint8Array, next: Uint8Array, masked: Uint8Array): boolean {
  let added = 0;
  let kept = 0;
  for (let i = 0; i < PIXELS; i++) {
    if (masked[TILE_INDEX[i]] || !differs(before, last, i)) continue;
    added++;
    if (!differs(last, next, i)) kept++;
  }
  return added > 0 && kept >= added * 0.9;
}

/** Whether only a centred strip near the bottom changed, as a new subtitle does. */
function captionOnly(before: Uint8Array, after: Uint8Array, masked: Uint8Array): boolean {
  const start = CAPTION_TOP * FRAME_WIDTH;
  const aboveOnly = Uint8Array.from(after);
  aboveOnly.set(before.subarray(start), start);
  if (changed(before, aboveOnly, masked) >= MIN_CHANGED) return false;
  let left = FRAME_WIDTH;
  let right = -1;
  for (let i = start; i < PIXELS; i++) {
    if (!differs(before, after, i) || masked[TILE_INDEX[i]]) continue;
    left = Math.min(left, i % FRAME_WIDTH);
    right = Math.max(right, i % FRAME_WIDTH);
  }
  return right >= 0 && Math.abs((left + right) / 2 - FRAME_WIDTH / 2) <= CAPTION_OFF_CENTRE;
}

/** Where on the screen the changed tiles are, in words. */
function describeRegion(perTile: Uint32Array, share: number): string {
  let minX = TILES_X, maxX = -1, minY = TILES_Y, maxY = -1;
  for (let t = 0; t < TILES; t++) {
    if (perTile[t] < TILE_MOVED) continue;
    const x = t % TILES_X;
    const y = Math.floor(t / TILES_X);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  if (maxX < 0) return "a small area";
  const wide = (maxX - minX + 1) / TILES_X;
  const tall = (maxY - minY + 1) / TILES_Y;
  if ((wide > 0.7 && tall > 0.7) || share > 0.4) return "most of the screen";
  const cx = (minX + maxX + 1) / 2 / TILES_X;
  const cy = (minY + maxY + 1) / 2 / TILES_Y;
  const row = cy < 1 / 3 ? "top" : cy > 2 / 3 ? "bottom" : "middle";
  const column = cx < 1 / 3 ? "left" : cx > 2 / 3 ? "right" : "centre";
  return row === "middle" && column === "centre" ? "the centre" : `the ${row} ${column}`;
}

export function checkMaxMoments(maxMoments: number): void {
  if (!Number.isInteger(maxMoments) || maxMoments < 1) throw new Error(`maxMoments must be a positive whole number (got ${maxMoments})`);
}

export class ScreenChangeDetector {
  private readonly frameMs: number;
  private readonly settleFrames: number;
  private readonly busyFrames: number;
  private index = 0;
  /** The last `settleFrames` frames, oldest first. */
  private recent: Uint8Array[] = [];
  /** Per frame-to-frame step in the busy window: which tiles moved. */
  private moves: Uint8Array[] = [];
  private movedCount = new Uint16Array(TILES);
  /** The latest settled screen, taken or not: what changes are measured against. */
  private current: Uint8Array | null = null;
  private currentSinceMs = 0;
  private currentCandidate: Candidate | null = null;
  private changeStartedMs: number | null = null;
  private candidates: Candidate[] = [];
  /** Settled changes that touched only where subtitles sit. */
  private captionChanges = 0;

  constructor(readonly fps: number) {
    if (!(fps > 0)) throw new Error(`fps must be positive (got ${fps})`);
    this.frameMs = 1000 / fps;
    this.settleFrames = Math.max(2, Math.round(SETTLE_MS / this.frameMs) + 1);
    this.busyFrames = Math.max(4, Math.round(BUSY_WINDOW_MS / this.frameMs));
  }

  /** The next frame: FRAME_WIDTH x FRAME_HEIGHT grayscale bytes. Copied. */
  push(frame: Uint8Array): void {
    if (frame.length !== PIXELS) throw new Error(`a frame is ${PIXELS} bytes (got ${frame.length})`);
    const pixels = Uint8Array.from(frame);
    const now = this.index++ * this.frameMs;
    const previous = this.recent[this.recent.length - 1];
    this.recent.push(pixels);
    if (this.recent.length > this.settleFrames) this.recent.shift();
    if (!previous) {
      this.current = pixels;
      this.take(pixels, NO_MASK, null, 0, 0, 1, "the whole screen");
      return;
    }
    this.trackMovement(previous, pixels);
    const masked = this.busyTiles();
    const current = this.current!;

    const perTile = new Uint32Array(TILES);
    const fromCurrent = changed(current, pixels, masked, perTile);
    if (fromCurrent < MIN_CHANGED) {
      this.changeStartedMs = null;
      return;
    }
    this.changeStartedMs ??= now;

    // Still: nothing in the window differs from this frame. Comparing with the
    // whole window, not only the previous frame, keeps a slow fade moving.
    const still =
      this.recent.length === this.settleFrames && this.recent.every((f) => f === pixels || changed(f, pixels, masked) < MIN_CHANGED);
    const neverSettles = !still && now - this.changeStartedMs >= MOVING_SAMPLE_MS;
    if (!still && !neverSettles) return;

    const appeared = still ? this.changeStartedMs : now;
    this.settle(pixels, masked, appeared, now, fromCurrent / PIXELS, describeRegion(perTile, fromCurrent / PIXELS));
  }

  private settle(pixels: Uint8Array, masked: Uint8Array, appeared: number, now: number, novelty: number, where: string): void {
    const before = this.current!;
    const last = this.currentCandidate;
    if (last) last.dwellMs += appeared - this.currentSinceMs;
    this.current = pixels;
    this.currentSinceMs = appeared;
    this.changeStartedMs = null;
    // Counted here, before merging and revisits hide how often it happens.
    if (captionOnly(before, pixels, masked)) this.captionChanges++;

    const seen = this.candidates.find((c) => changed(c.pixels, pixels, union(c.masked, masked)) < MIN_CHANGED);
    if (seen) {
      this.currentCandidate = seen;
      return;
    }
    // Only into the newest take: extending one the recording returned to would
    // move its frame past screens taken in between.
    if (last && last === this.candidates[this.candidates.length - 1] && last.before && appeared - last.appearedMs <= MERGE_MS && novelty < MERGE_MAX_SHARE && keepsAddition(last.before, last.pixels, pixels, masked)) {
      // Same screen, further along: the later frame shows everything.
      last.pixels = pixels;
      last.masked = Uint8Array.from(masked);
      last.frameMs = now;
      const whole = new Uint32Array(TILES);
      last.novelty = changed(last.before, pixels, masked, whole) / PIXELS;
      last.where = describeRegion(whole, last.novelty);
      return;
    }
    this.take(pixels, masked, before, appeared, now, novelty, where);
  }

  private take(pixels: Uint8Array, masked: Uint8Array, before: Uint8Array | null, appeared: number, now: number, novelty: number, where: string): void {
    const candidate: Candidate = { pixels, masked: Uint8Array.from(masked), before, appearedMs: appeared, frameMs: now, novelty, dwellMs: 0, where };
    this.candidates.push(candidate);
    this.currentCandidate = candidate;
    if (this.candidates.length > MAX_CANDIDATES) {
      const weakest = this.candidates.slice(1, -1).reduce((a, b) => (score(b) < score(a) ? b : a));
      this.candidates.splice(this.candidates.indexOf(weakest), 1);
    }
  }

  private trackMovement(previous: Uint8Array, pixels: Uint8Array): void {
    const perTile = new Uint32Array(TILES);
    changed(previous, pixels, NO_MASK, perTile);
    const moved = Uint8Array.from(perTile, (n) => (n >= TILE_MOVED ? 1 : 0));
    this.moves.push(moved);
    for (let t = 0; t < TILES; t++) this.movedCount[t] += moved[t];
    if (this.moves.length > this.busyFrames) {
      const old = this.moves.shift()!;
      for (let t = 0; t < TILES; t++) this.movedCount[t] -= old[t];
    }
  }

  private busyTiles(): Uint8Array {
    // Too little history, or most of the screen moving (a playing video, a long
    // scroll): leave nothing out.
    if (this.moves.length < this.busyFrames / 2) return NO_MASK;
    const need = Math.ceil(this.moves.length * BUSY_SHARE);
    const masked = Uint8Array.from(this.movedCount, (n) => (n >= need ? 1 : 0));
    return masked.reduce((a, b) => a + b, 0) > TILES / 2 ? NO_MASK : masked;
  }

  /** The chosen screens in time order, at most `maxMoments`; the first is always kept. */
  finish(maxMoments = DEFAULT_MAX_SCREEN_MOMENTS): ScreenMoment[] {
    checkMaxMoments(maxMoments);
    if (this.currentCandidate) {
      const end = this.index * this.frameMs;
      this.currentCandidate.dwellMs += Math.max(0, end - this.currentSinceMs);
      this.currentSinceMs = end;
    }
    const [first, ...others] = this.candidates;
    if (!first) return [];
    const rest = this.captionChanges >= CAPTION_REPEATS ? others.filter((c) => !captionOnly(c.before!, c.pixels, c.masked)) : others;
    const kept = [first, ...rest.sort((a, b) => score(b) - score(a)).slice(0, maxMoments - 1)];
    return kept
      .sort((a, b) => a.appearedMs - b.appearedMs)
      .map((c) => ({
        timestamp_ms: Math.round(c.appearedMs),
        frame_at_ms: Math.round(c.frameMs),
        reason:
          c.before === null
            ? "First screen of the recording."
            : `Screen changed in ${c.where} (about ${Math.max(1, Math.round(c.novelty * 100))}% of pixels).`,
        source: "screen" as const,
      }));
  }
}

/** How much a screen is worth keeping: how new it is and how long it stayed. */
function score(c: Candidate): number {
  return Math.sqrt(c.novelty) * Math.log2(2 + c.dwellMs / 1000);
}
