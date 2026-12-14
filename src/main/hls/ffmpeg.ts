import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { spawn } from 'node:child_process'
import { killTree } from '../proc.ts'
import { getPaths } from '../bootstrap/paths.ts'
import { fetchGuarded } from '../fetch-guard.ts'
import { readResponseText } from '../response-limit.ts'
import { logger } from '../log.ts'
import { parseFfmpegVersion } from '../tools-version.ts'
import { verifyArchiveDigest } from './archive-digest.ts'
import { replaceVerifiedExecutable } from './replace-executable.ts'

const log = logger('ffmpeg')

/**
 * The installer ships ffmpeg. An updated copy in %APPDATA%/Draco/bin takes
 * priority, keeping updates writable even for installs under Program Files.
 * PATH and downloading remain fallbacks for development or damaged installs.
 */

/*
 * gyan.dev's "essentials" build is first because it is a quarter of the size and
 * still contains everything a remux needs. The full GPL build from GitHub is the
 * fallback: a stable URL worth having, but 170 MB is a lot of transfer to ask a
 * flaky connection to complete in one piece.
 */
const SOURCES: Array<{ url: string; sha256Url: string }> = [
  {
    url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
    // Published beside the archive, so the thing we are about to run can be
    // checked against what the publisher says it should be rather than trusted
    // on the strength of the transport alone.
    sha256Url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256'
  },
  {
    url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip',
    // Published beside the archive in the same release. Without it this
    // fallback fetched 170 MB and ran it on the strength of TLS alone, while
    // the primary source was checked - an inconsistency that only showed up
    // when the primary was down, which is exactly the worst moment for it.
    sha256Url:
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip.sha256'
  }
]

/** Where the release channel publishes the version number on its own. */
const VERSION_URL = 'https://www.gyan.dev/ffmpeg/builds/release-version'

/** Anything smaller is a redirect stub or an error page, not a build archive. */
const MIN_ZIP_BYTES = 10_000_000

/** How long the mirror gets to answer at all. */
const CONNECT_TIMEOUT_MS = 30_000
/** How long it may then go without producing a byte. */
const STALL_TIMEOUT_MS = 60_000

export interface ProvisionProgress {
  stage: 'downloading' | 'extracting'
  percent: number | null
}

let inFlight: Promise<string> | null = null

/**
 * Returns the path to ffmpeg.exe, fetching it if this is the first time.
 *
 * Concurrent callers share one download - two HLS tasks finishing at the same
 * moment must not race to write the same file.
 */
function systemTool(name: string): string {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', name)
}

export function ensureFfmpeg(onProgress?: (p: ProvisionProgress) => void, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('Cancelled'))
  if (!inFlight) {
    inFlight = provision(onProgress).finally(() => {
      inFlight = null
    })
  }
  const pending = inFlight
  if (!signal) return pending
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('Cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err) }
    )
  })
}

async function provision(onProgress?: (p: ProvisionProgress) => void): Promise<string> {
  const target = getPaths().ffmpegExe
  if (await isUsable(target)) return target
  const bundled = getPaths().bundledFfmpegExe
  if (await isUsable(bundled)) return bundled

  /*
   * A copy already on PATH is worth finding before fetching a second one. Plenty
   * of machines already have ffmpeg installed, and the alternative - downloading
   * 170 MB that fails on a flaky link - leaves a finished download sitting on
   * "Muxing" with nothing to mux it.
   */
  const onPath = await findOnPath('ffmpeg.exe')
  if (onPath && (await isUsable(onPath))) {
    log.info(`using ffmpeg from PATH: ${onPath}`)
    return onPath
  }

  return installFromSources(target, onProgress)
}

/**
 * Fetches a build into `%APPDATA%/Draco/bin`, whatever is there already.
 *
 * Separate from `provision` because updating is the one caller that must not
 * take the copy in hand as an answer - that copy is the thing being replaced.
 */
export async function reinstallFfmpeg(onProgress?: (p: ProvisionProgress) => void): Promise<string> {
  if (inFlight) return inFlight
  inFlight = installFromSources(getPaths().ffmpegExe, onProgress).finally(() => {
    inFlight = null
  })
  return inFlight
}

/** Where ffmpeg would come from right now, and whether Draco owns that copy. */
export async function locateFfmpeg(): Promise<{ path: string; managed: boolean } | null> {
  const target = getPaths().ffmpegExe
  if (await isUsable(target)) return { path: target, managed: true }
  const bundled = getPaths().bundledFfmpegExe
  if (await isUsable(bundled)) return { path: bundled, managed: true }
  const onPath = await findOnPath('ffmpeg.exe')
  if (onPath && (await isUsable(onPath))) return { path: onPath, managed: false }
  return null
}

/** The version string of a build, e.g. `7.1` from ffmpeg's own banner. */
export async function ffmpegVersion(path: string): Promise<string | null> {
  const output = await capture(path, ['-version'])
  return parseFfmpegVersion(output)
}

/** The version the release channel is publishing, or null if it would not say. */
export async function latestFfmpegVersion(): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS)
  try {
    const res = await fetchGuarded(VERSION_URL, {
      signal: controller.signal, timeoutMs: CONNECT_TIMEOUT_MS, requireHttps: true
    })
    if (!res.ok) return null
    return parseFfmpegVersion((await readResponseText(res, 4096)).slice(0, 200))
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function installFromSources(
  target: string,
  onProgress?: (p: ProvisionProgress) => void
): Promise<string> {
  await mkdir(dirname(target), { recursive: true })

  let lastError: Error | null = null
  for (const source of SOURCES) {
    try {
      await install(source, target, onProgress)
      log.info(`installed ffmpeg from ${source.url}`)
      return target
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      log.warn(`ffmpeg source failed (${source.url}): ${lastError.message}`)
    }
  }

  throw new Error('Could not obtain ffmpeg: ' + (lastError?.message ?? 'unknown error'))
}

async function install(
  source: { url: string; sha256Url: string },
  target: string,
  onProgress?: (p: ProvisionProgress) => void
): Promise<void> {
  const url = source.url
  const work = await mkdtemp(join(tmpdir(), 'draco-ffmpeg-'))
  const zipPath = join(work, 'build.zip')

  try {
    // Announced before the request rather than on the first chunk: connecting to
    // a slow mirror can take many seconds, and until then the caller's own label
    // ("Muxing") is left on screen describing the wrong thing entirely.
    onProgress?.({ stage: 'downloading', percent: null })
    await download(url, zipPath, onProgress)

    await verifyArchiveDigest(zipPath, source.sha256Url)

    onProgress?.({ stage: 'extracting', percent: null })

    /*
     * Extraction uses Windows' own bsdtar (`tar` has shipped in Windows since
     * 10 1803 and reads zip). Pulling in a zip library for one optional binary
     * would be a dependency the other 99% of the app never touches.
     *
     * The archive is named relatively with `cwd` set rather than passed as an
     * absolute path: tar reads `host:path` as a remote spec, so a path starting
     * `C:\` comes back as "Cannot connect to C: resolve failed". A relative
     * name has no colon in it and no such ambiguity.
     *
     * It costs unpacking the whole archive to a temp folder, which is thrown
     * away immediately afterwards.
     */
    await run(systemTool('tar.exe'), ['-xf', 'build.zip'], work, 10 * 60_000)

    const found = await findFile(work, 'ffmpeg.exe')
    if (!found) throw new Error('The archive contained no ffmpeg.exe')

    // Stage beside the current executable so an update failure leaves the
    // working copy intact. Test the staged binary before replacing anything.
    await replaceVerifiedExecutable(found, target, isUsable)
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

async function download(
  url: string,
  destPath: string,
  onProgress?: (p: ProvisionProgress) => void
): Promise<void> {
  /*
   * Both timeouts matter. Without them a mirror that accepts the connection and
   * then goes quiet leaves the whole download parked on "Muxing" indefinitely -
   * fetch has no timeout of its own and pipeline waits forever on a live socket.
   */
  const controller = new AbortController()
  let stall: NodeJS.Timeout = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS)
  const resetStall = (): void => {
    clearTimeout(stall)
    stall = setTimeout(() => controller.abort(), STALL_TIMEOUT_MS)
  }

  try {
    const res = await fetchGuarded(url, {
      headers: { 'user-agent': 'Draco' },
      signal: controller.signal,
      timeoutMs: STALL_TIMEOUT_MS,
      requireHttps: true
    })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
    resetStall()

    const lengthHeader = res.headers.get('content-length')
    const total = lengthHeader ? Number(lengthHeader) : null
    let received = 0
    let lastEmit = 0
    let lastPercent = -1

    const file = createWriteStream(destPath)
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        resetStall()
        const percent = total ? Math.min(100, (received / total) * 100) : null
        const now = Date.now()
        // The UI only ever shows Math.round(percent), so anything finer than
        // that or faster than 250ms is a broadcast nobody can see.
        const roundedChanged = percent !== null && Math.round(percent) !== lastPercent
        if (now - lastEmit >= 250 || roundedChanged) {
          lastEmit = now
          if (percent !== null) lastPercent = Math.round(percent)
          onProgress?.({ stage: 'downloading', percent })
        }
        callback(null, chunk)
      }
    })

    // Keep the destination in the pipeline so disk failures reject this
    // operation and destroy the HTTP body instead of crashing main with an
    // unhandled WriteStream error.
    await pipeline(res.body as unknown as NodeJS.ReadableStream, counter, file)

    /*
     * A stream that ends early does not always reject: the peer can close the
     * connection cleanly mid-body and `pipeline` resolves on a partial file. That
     * is how a 170 MB archive arrived as 152 MB and reached tar as "this does not
     * look like a tar archive" - a confusing error a long way from its cause.
     * Content-Length is the only thing that catches it.
     */
    const written = await stat(destPath)
    if (total !== null && written.size !== total) {
      throw new Error(`Download ended early: got ${written.size} of ${total} bytes`)
    }
    if (written.size < MIN_ZIP_BYTES) {
      throw new Error(`Archive is only ${written.size} bytes; the source returned something else`)
    }
  } catch (err) {
    if (controller.signal.aborted) throw new Error(`Timed out fetching ${url}`)
    throw err
  } finally {
    clearTimeout(stall)
  }
}

/** Runs a binary for its own output; used only for version banners. */
function capture(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let stdout = ''
    const timer = setTimeout(() => killTree(child), 15_000)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString('utf8')).slice(0, 4096)
    })
    child.on('error', () => { clearTimeout(timer); resolve('') })
    child.on('close', () => { clearTimeout(timer); resolve(stdout) })
  })
}

/** Depth-first search for a filename inside an extracted tree. */
async function findFile(root: string, name: string): Promise<string | null> {
  const entries = await readdir(root, { withFileTypes: true })

  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      const nested = await findFile(full, name)
      if (nested) return nested
    } else if (entry.name.toLowerCase() === name) {
      return full
    }
  }
  return null
}

/** A binary that exists but will not report a version is not a binary we can use. */
async function isUsable(path: string): Promise<boolean> {
  try {
    await stat(path)
  } catch {
    return false
  }

  try {
    await run(path, ['-version'])
    return true
  } catch {
    return false
  }
}

/**
 * Locates a binary the user already has. Mirrors what `youtube.ts` does for
 * yt-dlp: an ffmpeg already on PATH is the same ffmpeg we would download.
 */
async function findOnPath(name: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(systemTool('where.exe'), [name], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })

    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString('utf8')).slice(0, 4096)
    })
    child.on('error', () => resolve(null))
    child.on('close', () => {
      const first = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean)
      resolve(first || null)
    })
  })
}

function run(command: string, args: string[], cwd?: string, timeoutMs = 120_000): Promise<void> {
  return new Promise((resolve, reject) => {
    // Argument array with shell:false throughout - none of these paths are
    // allowed anywhere near a command line the shell gets to parse.
    // stdout is discarded rather than piped: `ffmpeg -version` is verbose, and
    // an unread pipe is a buffer waiting to fill up and wedge the child.
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      cwd,
      stdio: ['ignore', 'ignore', 'pipe']
    })

    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000)
    })

    // A wedged child on the provisioning path parks the runner's whole
    // in-flight promise - pause() awaits it - so it must not be allowed to
    // hang forever.
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)

    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) reject(new Error(`${command} timed out after ${Math.round(timeoutMs / 1000)}s`))
      else if (code === 0) resolve()
      else reject(new Error(`${command} exited with ${code}: ${stderr.trim()}`))
    })
  })
}
