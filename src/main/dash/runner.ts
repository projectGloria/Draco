import { spawn, type ChildProcess } from 'node:child_process'
import { killTree } from '../proc.ts'
import { basename, extname, join } from 'node:path'
import { mkdir, rm, stat } from 'node:fs/promises'
import type { DownloadTask } from '../../shared/types.ts'
import type { RunnerContext } from '../engine/manager.ts'
import { discardReservedPath, uniquePath, moveFile } from '../engine/naming.ts'
import type { Runner } from '../engine/runner.ts'
import { taskWorkspaceDir } from '../engine/workspace.ts'
import { ensureFfmpeg } from '../hls/ffmpeg.ts'
import { ffmpegHeaders } from './headers.ts'
import { resolveMpd } from './manifest.ts'
import { unsupportedMpdPolicy } from './transfer-policy.ts'
import { verifyExpectedChecksum } from '../engine/checksum.ts'

const SPEED_WINDOW_MS = 3000

/** Downloads an unencrypted VOD MPD with ffmpeg's native DASH demuxer. */
export class MpdRunner implements Runner {
  readonly task: DownloadTask
  running = false

  private context: RunnerContext
  private controller = new AbortController()
  private child: ChildProcess | null = null
  private inFlight: Promise<void> | null = null
  private restarted = false
  private outputPath: string | null = null
  /** The final name `uniquePath` reserved, given back if the pull never lands. */
  private reservedTarget: string | null = null
  private samples: Array<{ t: number; received: number }> = []
  private durationSeconds: number | null = null
  private mediaSeconds = 0
  private lastProgressAt = 0
  private policyError: string | null = null
  private runStartedAt = Date.now()

  constructor(task: DownloadTask, context: RunnerContext) {
    this.task = task
    this.context = context
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.controller = new AbortController()
    this.samples = []
    this.policyError = null

    try {
      this.inFlight = this.run()
      await this.inFlight
      this.context.onFinished(this.task, null)
    } catch (error) {
      if (this.controller.signal.aborted) {
        this.task.status = 'paused'
        this.task.detail = null
        this.task.speed = 0
        this.task.eta = null
        this.context.onFinished(this.task, null)
      } else {
        if (this.outputPath) await rm(this.outputPath, { force: true }).catch(() => {})
        this.outputPath = null
        if (this.policyError) {
          this.task.received = 0
          this.task.segments = []
        }
        if (this.reservedTarget) await discardReservedPath(this.reservedTarget)
        this.reservedTarget = null
        const reason = error instanceof Error ? error : new Error(String(error))
        this.task.status = 'error'
        this.task.error = reason.message
        this.task.detail = null
        this.task.speed = 0
        this.task.eta = null
        this.context.onFinished(this.task, reason)
      }
    } finally {
      this.child = null
      this.inFlight = null
      this.running = false
    }
  }

  async pause(): Promise<void> {
    this.controller.abort()
    this.killChild()
    await this.inFlight?.catch(() => {})
    if (this.outputPath) await rm(this.outputPath, { force: true }).catch(() => {})
    if (this.reservedTarget) await discardReservedPath(this.reservedTarget)
    this.reservedTarget = null
    this.task.status = 'paused'
    this.task.detail = null
    this.task.speed = 0
    this.task.eta = null
    // ffmpeg cannot resume a DASH pull, so the output was just deleted and the
    // next start begins again from nothing. Leaving the byte counter where it
    // stood showed progress that no longer exists anywhere on disk.
    this.task.received = 0
    this.task.segments = []
    this.samples = []
    this.mediaSeconds = 0
    this.context.onUpdate(this.task)
  }

  tick(): void {
    if (!this.running) return
    if (this.child && !this.policyError) {
      this.policyError = unsupportedMpdPolicy(this.context.limiter)
      if (this.policyError) this.killChild()
    }
    const now = Date.now()
    this.samples.push({ t: now, received: this.task.received })
    while (this.samples.length > 2 && now - this.samples[0].t > SPEED_WINDOW_MS) this.samples.shift()
    const oldest = this.samples[0]
    const elapsed = (now - oldest.t) / 1000
    if (elapsed >= 0.25) this.task.speed = Math.max(0, (this.task.received - oldest.received) / elapsed)
    if (this.durationSeconds && this.mediaSeconds > 0) {
      const rate = this.mediaSeconds / Math.max(0.25, (now - this.runStartedAt) / 1000)
      this.task.eta = rate > 0 ? Math.max(0, Math.round((this.durationSeconds - this.mediaSeconds) / rate)) : null
    }

    if (this.task.status === 'downloading' && this.lastProgressAt > 0 && now - this.lastProgressAt > 5000) {
      if (this.task.detail === 'Downloading MPEG-DASH media…') {
        this.task.detail = 'Streaming MPEG-DASH media (engine active)…'
      }
    } else if (this.task.status === 'downloading' && this.task.detail === 'Streaming MPEG-DASH media (engine active)…') {
      this.task.detail = 'Downloading MPEG-DASH media…'
    }
  }

  async resetForRestart(): Promise<boolean> {
    if (this.restarted) return false
    this.restarted = true
    this.killChild()
    if (this.outputPath) await rm(this.outputPath, { force: true }).catch(() => {})
    this.task.received = 0
    this.task.size = null
    this.task.segments = []
    this.task.error = null
    return true
  }

  private async run(): Promise<void> {
    this.assertSupportedPolicy()
    this.task.status = 'probing'
    this.task.error = null
    this.task.detail = 'Inspecting DASH manifest…'
    this.context.onUpdate(this.task)

    const resolved = await resolveMpd(this.task.url, this.task.headers, this.context.timeoutMs, this.controller.signal)
    if (this.controller.signal.aborted) throw new Error('Cancelled')
    this.assertSupportedPolicy()
    this.durationSeconds = resolved.summary.durationSeconds
    this.task.finalUrl = resolved.variants[0].url
    this.task.mimeType = 'video/mp4'
    this.task.resumable = false
    await this.context.onProbed?.(this.task)
    if (this.controller.signal.aborted) throw new Error('Cancelled')

    this.task.detail = 'Preparing media engine…'
    this.context.onUpdate(this.task)
    const ffmpegPath = await ensureFfmpeg((progress) => {
      this.task.detail = progress.stage === 'downloading'
        ? `Fetching ffmpeg${progress.percent === null ? '…' : ` ${Math.round(progress.percent)}%`}`
        : 'Unpacking ffmpeg…'
      this.context.onUpdate(this.task)
    }, this.controller.signal)
    if (this.controller.signal.aborted) throw new Error('Cancelled')
    this.assertSupportedPolicy()

    const extension = extname(this.task.filename) || '.mp4'
    const tempDir = taskWorkspaceDir(this.task.dir, this.task.id, this.context.tempDir)
    await mkdir(tempDir, { recursive: true })
    this.outputPath = join(tempDir, `${basename(this.task.filename, extension)}.draco-dash-temp${extension}`)
    await rm(this.outputPath, { force: true }).catch(() => {})

    this.task.status = 'downloading'
    this.task.detail = 'Downloading MPEG-DASH media…'
    this.runStartedAt = Date.now()
    this.task.startedAt = this.task.startedAt ?? Date.now()
    this.lastProgressAt = Date.now()
    this.task.connections = 1
    this.context.onUpdate(this.task)

    await this.runFfmpeg(ffmpegPath, this.task.finalUrl, this.outputPath)
    if (this.controller.signal.aborted) throw new Error('Cancelled')
    this.assertSupportedPolicy()

    if (this.task.expectedChecksum) {
      this.task.detail = 'Verifying checksum...'
      this.context.onUpdate(this.task)
      await verifyExpectedChecksum(this.outputPath, this.task.expectedChecksum, this.controller.signal)
    }
    if (this.controller.signal.aborted) throw new Error('Cancelled')

    const targetPath = await uniquePath(this.task.dir, this.task.filename)
    this.reservedTarget = targetPath
    try {
      await moveFile(this.outputPath, targetPath)
      this.reservedTarget = null
    } catch (err) {
      await discardReservedPath(targetPath)
      this.reservedTarget = null
      throw err
    }

    const info = await stat(targetPath)
    this.task.filename = basename(targetPath)
    this.task.size = info.size
    this.task.received = info.size
    this.task.status = 'done'
    this.task.completedAt = Date.now()
    this.task.detail = null
    this.task.speed = 0
    this.task.eta = null
    this.outputPath = null
  }

  private runFfmpeg(ffmpegPath: string, url: string, outputPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.controller.signal.aborted) {
        reject(new Error('Cancelled'))
        return
      }
      this.assertSupportedPolicy()
      const args = ['-y', '-nostdin', '-hide_banner', '-loglevel', 'error']
      // httpproxy: ffmpeg's TLS layer tunnels https through -http_proxy with
      // the httpproxy protocol, and nested protocols inherit this whitelist.
      args.push('-protocol_whitelist', 'http,https,tcp,tls,httpproxy')
      args.push('-rw_timeout', String(Math.max(1, Math.round(this.context.timeoutMs * 1000))))
      if (this.context.proxyUrl) args.push('-http_proxy', this.context.proxyUrl)
      const headerBlock = ffmpegHeaders(this.task.headers)
      if (headerBlock) args.push('-headers', headerBlock)
      // Automatic stream selection chooses the highest-resolution video and
      // one audio stream. Mapping every DASH stream saves every representation
      // (including lower qualities) into the user's one requested download.
      args.push('-i', url, '-c', 'copy', '-progress', 'pipe:1', '-nostats')
      if (outputPath.toLowerCase().endsWith('.mp4')) args.push('-movflags', '+faststart')
      args.push(outputPath)

      const child = spawn(ffmpegPath, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      this.child = child
      let stderr = ''
      let stdout = ''

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        const lines = stdout.split(/\r?\n/)
        stdout = lines.pop() ?? ''
        for (const line of lines) this.consumeProgress(line)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-4000)
      })

      const onAbort = (): void => this.killChild()
      if (this.controller.signal.aborted) {
        this.killChild()
      } else {
        this.controller.signal.addEventListener('abort', onAbort, { once: true })
      }
      let processError: Error | null = null
      child.on('error', (error) => { processError = error })
      child.on('close', async (code) => {
        this.controller.signal.removeEventListener('abort', onAbort)
        this.child = null
        if (processError) {
          await rm(outputPath, { force: true }).catch(() => {})
          reject(processError)
        } else if (this.policyError) {
          reject(new Error(this.policyError))
        } else if (this.controller.signal.aborted) {
          await rm(outputPath, { force: true }).catch(() => {})
          reject(new Error('Cancelled'))
        } else if (code === 0) resolve()
        else {
          await rm(outputPath, { force: true }).catch(() => {})
          reject(new Error(`Media engine failed (${code}): ${stderr.trim().split(/\r?\n/).pop() ?? 'unknown error'}`))
        }
      })
    })
  }

  private consumeProgress(line: string): void {
    const separator = line.indexOf('=')
    if (separator < 1) return
    const key = line.slice(0, separator)
    const value = line.slice(separator + 1)
    if (key === 'total_size' && /^\d+$/.test(value)) {
      this.task.received = Number(value)
      this.lastProgressAt = Date.now()
    }
    if (key === 'out_time_us' && /^\d+$/.test(value)) {
      this.mediaSeconds = Number(value) / 1_000_000
      this.lastProgressAt = Date.now()
    }
    // Not broadcast from here: tick() already reads task.received on the
    // manager's shared ticker, so the figure reaches the UI through the 4 Hz
    // progress feed without a full task-list emit twice a second.
  }

  private killChild(): void {
    if (this.child) killTree(this.child)
  }

  private assertSupportedPolicy(): void {
    this.policyError ??= unsupportedMpdPolicy(this.context.limiter)
    if (this.policyError) throw new Error(this.policyError)
  }
}
