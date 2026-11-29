/**
 * ffmpeg in front of ScreenChangeDetector: the video is decoded to small
 * grayscale frames on a pipe. Nothing is written to disk and nothing leaves
 * the machine.
 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { checkMaxMoments, DEFAULT_MAX_SCREEN_MOMENTS, FRAME_HEIGHT, FRAME_WIDTH, ScreenChangeDetector, type ScreenMoment } from "./detect.js";

/** Frames looked at per second of video. */
const SAMPLE_FPS = 4;

export interface ScreenMomentOptions {
  maxMoments?: number;
  /** Default: CLIPY_FFMPEG, else ffmpeg on PATH. */
  ffmpegPath?: string;
  signal?: AbortSignal;
}

export function detectScreenMoments(videoPath: string, options: ScreenMomentOptions = {}): Promise<ScreenMoment[]> {
  const { maxMoments = DEFAULT_MAX_SCREEN_MOMENTS, signal } = options;
  const ffmpeg = options.ffmpegPath ?? (process.env.CLIPY_FFMPEG || "ffmpeg");
  const detector = new ScreenChangeDetector(SAMPLE_FPS);
  const frameBytes = FRAME_WIDTH * FRAME_HEIGHT;

  return new Promise((done, fail) => {
    // Checked before decoding: finish() throwing later would be uncaught.
    checkMaxMoments(maxMoments);
    signal?.throwIfAborted();
    const child = spawn(
      ffmpeg,
      [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        // file: keeps a name such as take2:final.mp4 from being read as a protocol.
        "-i",
        `file:${resolve(videoPath)}`,
        "-map",
        "0:v:0",
        "-vf",
        `fps=${SAMPLE_FPS},scale=${FRAME_WIDTH}:${FRAME_HEIGHT}:flags=area,format=gray`,
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const frame = new Uint8Array(frameBytes);
    let filled = 0;
    let frames = 0;
    let stderr = "";
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      child.kill("SIGKILL");
    };
    const onAbort = () => stop(signal!.reason as Error);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      let offset = 0;
      try {
        while (offset < chunk.length && !failure) {
          const take = Math.min(frameBytes - filled, chunk.length - offset);
          frame.set(chunk.subarray(offset, offset + take), filled);
          filled += take;
          offset += take;
          if (filled === frameBytes) {
            detector.push(frame);
            frames++;
            filled = 0;
          }
        }
      } catch (error) {
        stop(error as Error);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => {
      stderr = (stderr + text).slice(-4096);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure ??= new Error(error.code === "ENOENT" ? "ffmpeg was not found; install it or set CLIPY_FFMPEG" : `ffmpeg could not start: ${error.message}`);
    });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (failure) return fail(failure);
      // A damaged tail still leaves the screens before it.
      if (frames === 0) return fail(new Error(`ffmpeg read no video frames from ${videoPath} (exit ${code}): ${stderr.trim()}`));
      done(detector.finish(maxMoments));
    });
  });
}
