// The ffmpeg the repo's scripts use to turn pictures into video. It converts files and records nothing.
// Found in this order:
// - OIP_FFMPEG, a path to an ffmpeg the person chose.
// - The ffmpeg-static package, which downloads ffmpeg on npm install. A machine that blocks that download has none.
// - An ffmpeg on the PATH.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

let found

/** The path of an ffmpeg that runs, or null when there is none. */
export function ffmpegBinary() {
  if (found !== undefined) return found
  const candidates = []
  if (process.env.OIP_FFMPEG) candidates.push(process.env.OIP_FFMPEG)
  try {
    const bundled = createRequire(import.meta.url)('ffmpeg-static')
    if (typeof bundled === 'string' && existsSync(bundled)) candidates.push(bundled)
  } catch {
    // not installed
  }
  candidates.push('ffmpeg')
  found = candidates.find((bin) => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0) ?? null
  return found
}

export const FFMPEG_MISSING =
  'no ffmpeg found: npm install brings one (the ffmpeg-static package), or install ffmpeg and put it on the PATH, or set OIP_FFMPEG to its path'

/** Run ffmpeg with these arguments. Throws with the end of its output when it fails. */
export function runFfmpeg(args, label = 'ffmpeg') {
  const bin = ffmpegBinary()
  if (!bin) throw new Error(FFMPEG_MISSING)
  const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${label} failed (${r.status}): ${(r.stderr ?? '').trim().split('\n').slice(-3).join(' ')}`)
}

// H.264 in yuv420p with the index at the front: what browsers and GitHub play inline. Both sides even, as yuv420p needs.
const MP4 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-movflags', '+faststart']

/**
 * Numbered PNG frames (frame-00000.png, ...) in `dir` to an MP4 at `fps`, no wider than `maxWidth`.
 * GitHub takes an attached video up to 10 MB, so a PR clip stays 1280 wide.
 */
export function framesToMp4(dir, fps, out, { maxWidth = 1280 } = {}) {
  runFfmpeg(
    ['-framerate', String(fps), '-i', `${dir}/frame-%05d.png`, '-vf', `scale='min(${maxWidth},iw)':-2:flags=lanczos,pad=ceil(iw/2)*2:ceil(ih/2)*2`, ...MP4, out],
    'joining the frames',
  )
  return out
}

/** Two clips side by side at one height, `left` first, ending with the shorter one. */
export function besideMp4(left, right, out, { height = 720 } = {}) {
  runFfmpeg(
    ['-i', left, '-i', right, '-filter_complex', `[0:v]scale=-2:${height}[a];[1:v]scale=-2:${height}[b];[a][b]hstack=inputs=2:shortest=1`, ...MP4, out],
    'placing the clips side by side',
  )
  return out
}
