// Picks the screens of any video worth a screenshot, from the picture alone,
// and saves them with an index an agent can read. Uses ffmpeg; no model, no
// network, no API key.
//
// Run it from the repository root:
//   pnpm build
//   node examples/screen-moments.mjs path/to/video.mp4 [output-folder]

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { detectScreenMoments } from "../packages/moments/dist/index.js";

const [video, out = "screen-moments"] = process.argv.slice(2);
if (!video) {
  console.error("usage: node examples/screen-moments.mjs <video> [output-folder]");
  process.exit(2);
}

const ffmpeg = process.env.CLIPY_FFMPEG || "ffmpeg";
const moments = await detectScreenMoments(video);
mkdirSync(out, { recursive: true });

function clock(ms) {
  const total = Math.round(ms);
  const minutes = String(Math.floor(total / 60000)).padStart(2, "0");
  const seconds = String(Math.floor((total % 60000) / 1000)).padStart(2, "0");
  return `${minutes}:${seconds}.${String(total % 1000).padStart(3, "0")}`;
}

const lines = ["# Screens", ""];
for (const moment of moments) {
  const file = `${String(moment.frame_at_ms).padStart(12, "0")}.jpg`;
  execFileSync(ffmpeg, ["-v", "error", "-nostdin", "-y", "-ss", String(moment.frame_at_ms / 1000), "-i", `file:${resolve(video)}`, "-frames:v", "1", "-vf", "scale='min(1600,iw)':-2", join(out, file)]);
  lines.push(`- ${clock(moment.frame_at_ms)} ![](${file}) ${moment.reason}`);
  console.log(`${clock(moment.frame_at_ms)}  ${moment.reason}`);
}
writeFileSync(join(out, "index.md"), `${lines.join("\n")}\n`);
console.log(`${moments.length} screens saved to ${resolve(out)}`);
