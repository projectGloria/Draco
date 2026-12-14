import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { InstagramLink } from '../shared/instagram-link.ts'
import type { InstagramFetchProgress, InstagramProfilePreview, MediaVariant, YouTubeResolution } from '../shared/types.ts'
import { getPaths } from './bootstrap/paths.ts'
import { DEFAULT_USER_AGENT } from './engine/probe.ts'
import { fetchGuarded } from './fetch-guard.ts'
import { readResponseBytes } from './response-limit.ts'
import { logger } from './log.ts'
import { killTree } from './proc.ts'
import { explainCookieFailure, isCookieBrowser, type CookieSource } from './ytdlp-cookies.ts'

const log = logger('instagram')
const release = '2026.12.02'
const digest = 'ae0e6f2d6d9e17db2035609c0b82ea9fa22171fd2565fe7a1008dff6b7d9c475'
let installer: Promise<string> | undefined

export async function ensureGalleryDl(): Promise<string> {
  installer ??= install().catch(error => { installer = undefined; throw error })
  return installer
}

async function install(): Promise<string> {
  const dir = getPaths().bin
  const target = join(dir, `gallery-dl-${release}.exe`)
  const verified = (bytes: Buffer): boolean => createHash('sha256').update(bytes).digest('hex') === digest
  try {
    if (verified(await readFile(target))) return target
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const response = await fetchGuarded(`https://github.com/gdl-org/builds/releases/download/${release}/gallery-dl_windows.exe`, {
    requireHttps: true, allowPrivate: false, signal: AbortSignal.timeout(120_000)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Instagram extractor download failed (HTTP ${response.status})`)
  }
  const bytes = await readResponseBytes(response, 100 * 1024 * 1024)
  if (!verified(bytes)) throw new Error('Instagram extractor checksum mismatch')
  await mkdir(dir, { recursive: true })
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, bytes, { flag: 'wx' })
    await rename(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
  return target
}

function isAllowedInstagramMediaUrl(rawUrl: string): URL | null {
  let url: URL
  try { url = new URL(rawUrl) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/(^|\.)(cdninstagram\.com|fbcdn\.net|instagram\.com)$/i.test(url.hostname)) return null
  return url
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex: string) => {
      const code = parseInt(hex, 16)
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    })
    .replace(/&#(\d+);/g, (whole, dec: string) => {
      const code = parseInt(dec, 10)
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    })
}

function extractMetaContent(html: string, property: string): string | null {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const a = new RegExp(`<meta[^>]+property=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i').exec(html)
  if (a?.[1]) return decodeHtmlEntities(a[1]).trim()
  const b = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${escaped}["']`, 'i').exec(html)
  if (b?.[1]) return decodeHtmlEntities(b[1]).trim()
  return null
}

/** Parses profile display name and avatar URL from Instagram profile HTML meta tags. */
export function parseInstagramProfileHtml(html: string, link: InstagramLink): InstagramProfilePreview {
  const rawImage = extractMetaContent(html, 'og:image')
  const avatarUrl = rawImage ? (isAllowedInstagramMediaUrl(rawImage)?.href ?? null) : null
  const rawTitle = extractMetaContent(html, 'og:title')
  let displayName = link.name
  if (rawTitle) {
    // Typical format: "NASA (@nasa) • Instagram photos and videos"
    const cleaned = rawTitle
      .replace(/\s*[•·\-–—|]\s*Instagram.*$/i, '')
      .replace(new RegExp(`\\s*\\(@?${link.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)\\s*$`, 'i'), '')
      .trim()
    if (cleaned && !/^instagram$/i.test(cleaned) && !/^login$/i.test(cleaned)) {
      displayName = cleaned
    }
  }
  return {
    username: link.name,
    displayName,
    avatarUrl,
    url: link.url
  }
}

/**
 * Fetches just the profile picture and display name so copying a profile link
 * is instant and does not enumerate the entire account in the background.
 */
export async function resolveInstagramProfilePreview(
  link: InstagramLink,
  browser: CookieSource
): Promise<InstagramProfilePreview> {
  let preview: InstagramProfilePreview = {
    username: link.name,
    displayName: link.name,
    avatarUrl: null,
    url: link.url
  }

  try {
    const response = await fetchGuarded(link.url, {
      requireHttps: true,
      allowPrivate: false,
      signal: AbortSignal.timeout(10_000),
      headers: { 'user-agent': DEFAULT_USER_AGENT }
    })
    if (response.ok) {
      const bytes = await readResponseBytes(response, 2 * 1024 * 1024)
      preview = parseInstagramProfileHtml(bytes.toString('utf8'), link)
      if (preview.avatarUrl) return preview
    } else {
      await response.body?.cancel()
    }
  } catch (err) {
    log.warn(`profile HTML preview failed for ${link.name}: ${String(err)}`)
  }

  // Fallback for private accounts or pages without og:image: ask gallery-dl for avatar only.
  if (isCookieBrowser(browser)) {
    try {
      const executable = await ensureGalleryDl()
      const avatarPreview = await fetchAvatarWithGalleryDl(executable, link, browser)
      if (avatarPreview) return avatarPreview
    } catch (err) {
      log.warn(`gallery-dl avatar preview failed for ${link.name}: ${String(err)}`)
    }
  }

  return preview
}

async function fetchAvatarWithGalleryDl(
  executable: string,
  link: InstagramLink,
  browser: CookieSource
): Promise<InstagramProfilePreview | null> {
  const args = [
    '--config-ignore', '--no-colors', '--retries', '1', '--http-timeout', '15',
    '-o', 'extractor.instagram.include=avatar',
    '--range', '1',
    '--cookies-from-browser', `${browser}/instagram.com`,
    '--print', '{fullname|username}\t{display_url}',
    '--', link.url
  ]
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }
    })
    let found: InstagramProfilePreview | null = null
    const timer = setTimeout(() => killTree(child), 20_000)
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => {
      if (found || !line.trim()) return
      const [rawName, rawUrl] = line.split('\t')
      const validUrl = rawUrl ? isAllowedInstagramMediaUrl(rawUrl)?.href ?? null : null
      const displayName = rawName && rawName !== 'None' ? rawName.trim() : link.name
      if (validUrl || displayName !== link.name) {
        found = { username: link.name, displayName, avatarUrl: validUrl, url: link.url }
      }
    })
    child.once('error', () => { clearTimeout(timer); resolve(null) })
    child.once('close', () => { clearTimeout(timer); resolve(found) })
  })
}

const PRINT_FORMAT = '{post_shortcode|post_id|media_id}\t{media_id}\t{extension}\t{audio_url|video_url|display_url}\t{display_url}'

export function instagramArgs(link: InstagramLink, browser: CookieSource, outputFile?: string): string[] {
  const args = ['--config-ignore', '--no-colors', '--retries', '1', '--http-timeout', '30',
    '-o', 'extractor.instagram.videos=merged', '-o', 'extractor.instagram.audio=true']
  if (link.kind === 'profile') {
    args.push('-o', 'extractor.instagram.include=posts,reels,avatar,stories,highlights')
  }
  if (isCookieBrowser(browser)) args.push('--cookies-from-browser', `${browser}/instagram.com`)
  const printArgs = outputFile
    ? ['--print-to-file', PRINT_FORMAT, outputFile]
    : ['--print', PRINT_FORMAT]
  return [...args, ...printArgs, '--', link.url]
}

export function instagramAsset(line: string): { postKey: string; id: string; variant: MediaVariant } | null {
  const parts = line.split('\t')
  let rawPostKey: string | undefined
  let id: string | undefined
  let ext: string | undefined
  let rawUrl: string | undefined
  let rawThumb: string | undefined
  if (parts.length >= 4) {
    ;[rawPostKey, id, ext, rawUrl, rawThumb] = parts
  } else {
    ;[id, ext, rawUrl] = parts
    rawPostKey = id
  }
  if (!id || !ext || !rawUrl || !/^(?:avatar:)?[\w-]+$/.test(id) || !/^[a-z0-9]{2,5}$/i.test(ext)) return null
  const url = isAllowedInstagramMediaUrl(rawUrl)
  if (!url) return null
  const postKey = rawPostKey && rawPostKey !== 'None' && /^(?:avatar:)?[\w-]+$/.test(rawPostKey) ? rawPostKey : id
  const lowerExt = ext.toLowerCase()
  const filename = `${id.replace(':', '-')}.${lowerExt}`
  const thumbUrl = rawThumb && rawThumb !== 'None'
    ? isAllowedInstagramMediaUrl(rawThumb)?.href
    : /^(?:jpg|jpeg|png|webp|gif|avif)$/.test(lowerExt)
      ? url.href
      : undefined
  return {
    postKey,
    id,
    variant: {
      url: url.href,
      filename,
      ...(thumbUrl ? { thumbnailUrl: thumbUrl } : {}),
      label: filename,
      container: lowerExt,
      estimatedSize: null,
      height: null,
      bandwidth: null,
      codecs: null
    }
  }
}

function classifyInstagramProblem(diagnostic: string, browser: CookieSource): string {
  const cookieProblem = explainCookieFailure(diagnostic, browser)
  if (cookieProblem) return cookieProblem
  if (/429|rate.limit|too many requests/i.test(diagnostic)) {
    return 'Instagram rate-limited the lookup. Try again later.'
  }
  if (browser === 'none') {
    return 'Instagram requires a signed-in session. Select your logged-in browser in Options → Cookies (or pass --cookies-from-browser in the CLI).'
  }
  return 'Check the link and access to the account. Make sure your selected browser in Options → Cookies is signed into Instagram.'
}

export interface InstagramStreamHandle {
  stop(): void
  done: Promise<void>
}

/**
 * Streams media assets from an Instagram profile one by one as gallery-dl
 * discovers them, enforcing an optional post limit and supporting early stop.
 */
export function streamInstagramProfile(
  link: InstagramLink,
  browser: CookieSource,
  options: {
    limit: number | null
    onProgress(event: Omit<InstagramFetchProgress, 'sessionId'>): void
  }
): InstagramStreamHandle {
  const limit = options.limit !== null && Number.isFinite(options.limit) && options.limit > 0
    ? Math.floor(options.limit)
    : null
  let child: ChildProcess | null = null
  let stopped = false

  const stop = (): void => {
    stopped = true
    if (child) killTree(child)
  }

  const done = (async () => {
    let executable: string
    try {
      executable = await ensureGalleryDl()
    } catch (error) {
      options.onProgress({
        status: 'error',
        postCount: 0,
        itemCount: 0,
        limit,
        added: [],
        error: error instanceof Error ? error.message : String(error)
      })
      return
    }
    if (stopped) {
      options.onProgress({ status: 'stopped', postCount: 0, itemCount: 0, limit, added: [] })
      return
    }

    // PyInstaller's bundled Python block-buffers stdout when piped on Windows
    // even with PYTHONUNBUFFERED=1. --print-to-file flushes each item as it is
    // discovered so we can tail the file incrementally for real-time progress.
    const outFile = join(tmpdir(), `draco-ig-${randomUUID()}.tsv`)
    try {
      await new Promise<void>((resolve) => {
        const proc = spawn(executable, instagramArgs(link, browser, outFile), {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }
        })
        child = proc
        const seenPosts = new Set<string>()
        const assets = new Map<string, MediaVariant>()
        let pending: MediaVariant[] = []
        let limitReached = false
        let skipped = false
        let diagnostic = ''
        let readOffset = 0
        let remainder = ''
        let reading = false

        const emit = (status: InstagramFetchProgress['status'], extra?: { warning?: string; error?: string }): void => {
          const batch = pending
          pending = []
          options.onProgress({
            status,
            postCount: seenPosts.size,
            itemCount: assets.size,
            limit,
            added: batch,
            ...extra
          })
        }

        const consumeLine = (line: string): void => {
          if (stopped || limitReached || !line.trim()) return
          const asset = instagramAsset(line)
          if (!asset) {
            skipped = true
            return
          }
          if (limit !== null && !seenPosts.has(asset.postKey) && seenPosts.size >= limit) {
            limitReached = true
            killTree(proc)
            return
          }
          const key = asset.variant.filename ?? asset.id
          if (assets.has(key)) return
          seenPosts.add(asset.postKey)
          assets.set(key, asset.variant)
          pending.push(asset.variant)
        }

        const decoder = new StringDecoder('utf8')
        let drainChain: Promise<void> = Promise.resolve()
        let closed = false

        const runDrain = async (finalRead: boolean): Promise<void> => {
          if (!finalRead && closed) return
          let fh: Awaited<ReturnType<typeof open>> | null = null
          try {
            fh = await open(outFile, 'r')
            const info = await fh.stat()
            if (info.size > readOffset) {
              const length = info.size - readOffset
              const buf = Buffer.alloc(length)
              const { bytesRead } = await fh.read(buf, 0, length, readOffset)
              readOffset += bytesRead
              if (bytesRead > 0) {
                idleTimer.refresh()
                const chunk = decoder.write(buf.subarray(0, bytesRead))
                const text = remainder + chunk + (finalRead ? decoder.end() : '')
                const lines = text.split(/\r?\n/)
                remainder = finalRead ? '' : (lines.pop() ?? '')
                for (const line of lines) consumeLine(line)
              }
            } else if (finalRead) {
              const tail = remainder + decoder.end()
              remainder = ''
              if (tail.trim()) consumeLine(tail)
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              log.warn(`failed reading instagram stream file: ${String(err)}`)
            }
          } finally {
            await fh?.close()
          }
          if (!finalRead && !closed && pending.length > 0) {
            emit('fetching')
          }
        }

        const drainFile = (finalRead: boolean): Promise<void> => {
          if (reading && !finalRead) return drainChain
          if (finalRead) closed = true
          reading = true
          drainChain = drainChain
            .then(() => runDrain(finalRead))
            .finally(() => { reading = false })
          return drainChain
        }

        const idleTimer = setTimeout(() => killTree(proc), 180_000)
        const pollTimer = setInterval(() => {
          void drainFile(false)
        }, 200)

        proc.stderr.on('data', (chunk: Buffer) => {
          idleTimer.refresh()
          diagnostic = (diagnostic + chunk.toString()).slice(-4096)
        })

        proc.once('error', error => {
          clearTimeout(idleTimer)
          clearInterval(pollTimer)
          emit('error', { error: error.message })
          resolve()
        })

        proc.once('close', code => {
          clearTimeout(idleTimer)
          clearInterval(pollTimer)
          child = null
          void drainFile(true).finally(() => {
            if (stopped) {
              emit('stopped')
              resolve()
              return
            }
            if (limitReached) {
              emit('done')
              resolve()
              return
            }
            if (code !== 0 && diagnostic.trim()) {
              log.warn(`gallery-dl exited with ${code}: ${diagnostic.trim().slice(-600)}`)
            }
            const problem = classifyInstagramProblem(diagnostic, browser)
            if (!assets.size) {
              emit('error', { error: code === 0 && !skipped ? 'Instagram returned no downloadable media.' : problem })
              resolve()
              return
            }
            emit('done', {
              warning: code !== 0 || skipped ? `Only part of the Instagram media could be listed. ${problem}` : undefined
            })
            resolve()
          })
        })
      })
    } finally {
      await rm(outFile, { force: true })
    }
  })()

  return { stop, done }
}

export async function resolveInstagram(link: InstagramLink, browser: CookieSource): Promise<YouTubeResolution> {
  const executable = await ensureGalleryDl()
  return new Promise((resolve, reject) => {
    const child = spawn(executable, instagramArgs(link, browser), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' } })
    const assets = new Map<string, MediaVariant>()
    let skipped = false
    let diagnostic = ''
    // Large profiles can take hours. Only time out a stalled extractor.
    const timer = setTimeout(() => killTree(child), 180_000)
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => {
      timer.refresh()
      if (!line.trim()) return
      const asset = instagramAsset(line)
      if (asset) assets.set(asset.variant.filename ?? asset.id, asset.variant)
      else skipped = true
    })
    child.stderr.on('data', (chunk: Buffer) => {
      timer.refresh()
      diagnostic = (diagnostic + chunk.toString()).slice(-4096)
    })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      const variants = Array.from(assets.values())
      if (code !== 0 && diagnostic.trim()) {
        log.warn(`gallery-dl exited with ${code}: ${diagnostic.trim().slice(-600)}`)
      }
      const problem = classifyInstagramProblem(diagnostic, browser)
      if (!variants.length) {
        reject(new Error(code === 0 && !skipped ? 'Instagram returned no downloadable media.' : problem))
        return
      }
      resolve({ id: link.url, title: link.name, variants, profileFolder: link.kind === 'profile' ? link.name : undefined,
        warning: code !== 0 || skipped ? `Only part of the Instagram media could be listed. ${problem}` : undefined })
    })
  })
}
