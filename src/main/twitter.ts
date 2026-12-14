import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { randomUUID } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { MediaVariant, ProfileFetchProgress, ProfilePreview, RequestHeaders, YouTubeResolution } from '../shared/types.ts'
import { xStatusId, type XProfileLink } from '../shared/x-post.ts'
import { ensureGalleryDl, type InstagramStreamHandle } from './instagram.ts'
import { logger } from './log.ts'
import { fetchGuarded } from './fetch-guard.ts'
import { killTree } from './proc.ts'
import { readResponseText } from './response-limit.ts'
import { explainCookieFailure, isCookieBrowser, type CookieSource } from './ytdlp-cookies.ts'

const log = logger('twitter')

interface TwitterMediaDetail {
  type?: 'photo' | 'video' | 'animated_gif' | string
  media_url_https?: string
  original_info?: {
    width?: number
    height?: number
  }
  sizes?: {
    large?: { w?: number; h?: number }
    medium?: { w?: number; h?: number }
  }
  video_info?: {
    aspect_ratio?: [number, number]
    duration_millis?: number
    variants?: Array<{
      bitrate?: number
      content_type?: string
      url?: string
    }>
  }
}

interface TwitterTweetResult {
  text?: string
  user?: {
    name?: string
    screen_name?: string
    profile_image_url_https?: string
  }
  mediaDetails?: TwitterMediaDetail[]
  video?: {
    variants?: Array<{
      bitrate?: number
      content_type?: string
      url?: string
    }>
  }
}

/** Computes the verification token required by Twitter's syndication endpoint. */
export function tokenForTweet(id: string): string {
  // Snowflake IDs exceed Number.MAX_SAFE_INTEGER. The syndication token uses
  // JavaScript's floating-point conversion of the decimal ID intentionally.
  if (!/^\d{1,20}$/.test(id)) return ''
  const num = Number(id)
  if (!Number.isFinite(num) || num <= 0) return ''
  return ((num / 1e15) * Math.PI)
    .toString(36)
    .replace(/(0+|\.)/g, '')
}

/**
 * Resolves media from an X (Twitter) post via the syndication endpoint.
 * This directly extracts full-resolution photos, animated GIFs, and videos
 * without depending on external scrapers or authentication.
 */
export async function resolveTwitterPost(
  pageUrl: string,
  headers?: RequestHeaders
): Promise<YouTubeResolution | null> {
  const statusId = xStatusId(pageUrl)
  if (!statusId) return null

  const token = tokenForTweet(statusId)
  if (!token) return null

  const syndicationUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(statusId)}&token=${encodeURIComponent(token)}&lang=en`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)

  try {
    const reqHeaders: Record<string, string> = {
      'user-agent':
        headers?.userAgent ||
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      accept: 'application/json'
    }

    const res = await fetchGuarded(syndicationUrl, {
      headers: reqHeaders,
      signal: controller.signal,
      timeoutMs: 15_000,
      requireHttps: true
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      log.warn(`syndication endpoint returned HTTP ${res.status} for tweet ${statusId}`)
      return null
    }

    const text = await readResponseText(res, 2 * 1024 * 1024)
    if (!text.startsWith('{')) return null

    const data = JSON.parse(text) as TwitterTweetResult
    const mediaList = data.mediaDetails ?? []
    if (mediaList.length === 0 && !data.video) {
      log.info(`tweet ${statusId} carries no declared media details`)
      return null
    }

    const variants: MediaVariant[] = []
    let primaryThumbnail: string | null = null

    let photoIndex = 1
    let videoIndex = 1

    const hasMultipleItems = mediaList.length > 1

    for (const item of mediaList) {
      if (item.type === 'photo' && item.media_url_https) {
        if (!primaryThumbnail) primaryThumbnail = item.media_url_https
        const width = item.original_info?.width ?? item.sizes?.large?.w ?? null
        const height = item.original_info?.height ?? item.sizes?.large?.h ?? null
        const dimLabel = width && height ? ` (${width}x${height})` : ''
        const photoUrl = item.media_url_https.includes('?')
          ? item.media_url_https
          : `${item.media_url_https}?name=orig`

        const extMatch = /\.([a-z0-9]+)(?:\?|$)/i.exec(item.media_url_https)
        const container = extMatch ? extMatch[1].toLowerCase() : 'jpg'

        variants.push({
          label: hasMultipleItems ? `Photo ${photoIndex++}${dimLabel}` : `Photo${dimLabel}`,
          container,
          url: photoUrl,
          audioUrl: null,
          height,
          bandwidth: null,
          codecs: null,
          estimatedSize: null
        })
      } else if ((item.type === 'video' || item.type === 'animated_gif') && item.video_info?.variants) {
        if (!primaryThumbnail && item.media_url_https) primaryThumbnail = item.media_url_https
        const mp4s = item.video_info.variants
          .filter((v) => v.url && /video\/mp4/i.test(v.content_type ?? ''))
          .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))

        const isGif = item.type === 'animated_gif'
        if (hasMultipleItems && !isGif) {
          const best = mp4s[0]
          if (best?.url) {
            const dimMatch = /\/(\d+)x(\d+)\//.exec(best.url)
            const h = dimMatch ? Number(dimMatch[2]) : null
            const w = dimMatch ? Number(dimMatch[1]) : null
            const resolvedHeight = h && w ? (h > w ? w : h) : h

            const label = `Video ${videoIndex}${resolvedHeight ? ` (${resolvedHeight}p)` : ''}`
            variants.push({
              label,
              container: 'mp4',
              url: best.url,
              audioUrl: null,
              height: resolvedHeight,
              bandwidth: best.bitrate ?? null,
              codecs: 'avc1',
              estimatedSize: null
            })
          }
        } else {
          for (const v of mp4s) {
            if (!v.url) continue
            // Derive height from dimensions in URL (e.g. /720x1280/) or bitrate
            const dimMatch = /\/(\d+)x(\d+)\//.exec(v.url)
            const h = dimMatch ? Number(dimMatch[2]) : null
            const w = dimMatch ? Number(dimMatch[1]) : null
            const resolvedHeight = h && w ? (h > w ? w : h) : h

            const label = isGif
              ? `GIF${dimMatch ? ` (${dimMatch[1]}x${dimMatch[2]})` : ''}`
              : resolvedHeight
                ? `${resolvedHeight}p`
                : v.bitrate
                  ? `${Math.round(v.bitrate / 1000)} kbps`
                  : `Video ${videoIndex}`

            variants.push({
              label,
              container: 'mp4',
              url: v.url,
              audioUrl: null,
              height: resolvedHeight,
              bandwidth: v.bitrate ?? null,
              codecs: 'avc1',
              estimatedSize: null
            })
          }
        }
        videoIndex++
      }
    }

    if (variants.length === 0 && data.video?.variants) {
      const mp4s = data.video.variants
        .filter((v) => v.url && /video\/mp4/i.test(v.content_type ?? ''))
        .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))
      for (const v of mp4s) {
        if (!v.url) continue
        const dimMatch = /\/(\d+)x(\d+)\//.exec(v.url)
        const h = dimMatch ? Number(dimMatch[2]) : null
        const w = dimMatch ? Number(dimMatch[1]) : null
        const resolvedHeight = h && w ? (h > w ? w : h) : h
        const label = resolvedHeight ? `${resolvedHeight}p` : v.bitrate ? `${Math.round(v.bitrate / 1000)} kbps` : 'Video'
        variants.push({
          label,
          container: 'mp4',
          url: v.url,
          audioUrl: null,
          height: resolvedHeight,
          bandwidth: v.bitrate ?? null,
          codecs: 'avc1',
          estimatedSize: null
        })
      }
    }

    if (variants.length === 0) return null

    const userName = data.user?.name || data.user?.screen_name || 'X'
    const tweetSnippet = data.text ? data.text.trim().slice(0, 60).replace(/\s+/g, ' ') : ''
    const title = tweetSnippet ? `${userName}: "${tweetSnippet}"` : `${userName} on X`

    return {
      id: statusId,
      title,
      variants,
      thumbnailUrl: primaryThumbnail
    }
  } catch (err) {
    log.warn(`failed to resolve twitter post ${statusId}: ${String(err)}`)
    return null
  } finally {
    clearTimeout(timer)
  }
}

const MAX_PROFILE_ITEMS = 100
const TWITTER_MEDIA_HOST = /(?:^|\.)(?:pbs\.twimg\.com|video\.twimg\.com|ton\.twimg\.com)$/i

function isAllowedTwitterMediaUrl(rawUrl: string): URL | null {
  let url: URL
  try { url = new URL(rawUrl) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !TWITTER_MEDIA_HOST.test(url.hostname)) {
    return null
  }
  return url
}

/**
 * Resolves recent media from a Twitter/X profile via `gallery-dl`.
 * Capped to the newest 100 items so the Save As dialog stays responsive.
 */
export async function resolveTwitterProfile(
  profile: XProfileLink,
  browser: CookieSource
): Promise<YouTubeResolution> {
  const exe = await ensureGalleryDl()
  const args = [
    '--no-download',
    '--no-part',
    '--range', `1-${MAX_PROFILE_ITEMS}`,
    '--print', '{tweet_id}\t{num}\t{extension}\t{_url}\t{user[name]}\t{user[profile_image]}',
    ...(isCookieBrowser(browser) ? ['--cookies-from-browser', browser] : []),
    '--',
    profile.url
  ]

  const child = spawn(exe, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }
  })
  const variants: MediaVariant[] = []
  const seen = new Set<string>()
  let displayName: string | null = null
  let profileImage: string | null = null
  let stderr = ''
  let timedOut = false

  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 16_384) stderr += chunk.toString('utf8')
  })

  const timer = setTimeout(() => {
    timedOut = true
    killTree(child)
  }, 60_000)

  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const parts = line.split('\t')
    if (parts.length < 4) return
    const [tweetId, num, rawExt, rawUrl, rawName, rawAvatar] = parts
    const mediaUrl = isAllowedTwitterMediaUrl(rawUrl?.trim() ?? '')
    if (!mediaUrl || seen.has(mediaUrl.href)) return
    seen.add(mediaUrl.href)

    if (!displayName && rawName && rawName !== 'None') displayName = rawName.trim()
    if (!profileImage && rawAvatar && rawAvatar !== 'None') {
      profileImage = isAllowedTwitterMediaUrl(rawAvatar.trim())?.href ?? null
    }

    const ext = (rawExt?.trim().toLowerCase() || 'jpg').replace(/[^a-z0-9]/g, '') || 'jpg'
    const isVideo = ['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(ext)
    const safeId = (tweetId?.trim() || String(variants.length + 1)).replace(/[^a-zA-Z0-9_-]/g, '')
    const suffix = num && num !== 'None' && num !== '1' ? `_${num.replace(/[^0-9]/g, '')}` : ''
    variants.push({
      label: `${isVideo ? 'Video' : 'Photo'} · ${ext.toUpperCase()}`,
      container: ext,
      url: mediaUrl.href,
      thumbnailUrl: isVideo ? (profileImage ?? undefined) : mediaUrl.href,
      audioUrl: null,
      height: null,
      bandwidth: null,
      codecs: '',
      estimatedSize: null,
      filename: `twitter_${profile.username}_${safeId}${suffix}.${ext}`
    })
  })

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })

    if (variants.length > 0) {
      return {
        id: `twitter:${profile.username}`,
        title: displayName ? `${displayName} (@${profile.username})` : `@${profile.username}`,
        profileFolder: `Twitter/${profile.username}`,
        thumbnailUrl: profileImage,
        variants
      }
    }

    if (timedOut) {
      throw new Error(`Twitter lookup timed out for @${profile.username}.`)
    }
    const cookieHint = isCookieBrowser(browser) ? explainCookieFailure(stderr, browser) : null
    if (cookieHint) throw new Error(cookieHint)
    if (!isCookieBrowser(browser)) {
      throw new Error(
        `Twitter requires a signed-in browser session to fetch @${profile.username}. Select your logged-in browser in Options → Cookies.`
      )
    }
    const detail = stderr.trim().split(/\r?\n/).filter(Boolean).pop()
    log.warn(`gallery-dl returned no media for @${profile.username} (exit ${code}): ${detail ?? 'empty output'}`)
    throw new Error(
      `No downloadable media found for @${profile.username}. Make sure the account exists and your selected browser in Options → Cookies is signed into Twitter/X.`
    )
  } finally {
    clearTimeout(timer)
    lines.close()
  }
}

/**
 * Streams media assets from a Twitter/X profile incrementally as `gallery-dl`
 * discovers them, enforcing an optional post limit and supporting early stop.
 */
export function streamTwitterProfile(
  profile: XProfileLink,
  browser: CookieSource,
  options: {
    limit: number | null
    onProgress(event: Omit<ProfileFetchProgress, 'sessionId'>): void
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

    const outFile = join(tmpdir(), `draco-x-${randomUUID()}.tsv`)
    try {
      await new Promise<void>((resolve) => {
        const args = [
          '--config-ignore', '--no-colors', '--retries', '1', '--http-timeout', '30',
          '--no-download', '--no-part',
          ...(isCookieBrowser(browser) ? ['--cookies-from-browser', browser] : []),
          '--print-to-file', '{tweet_id}\t{num}\t{extension}\t{_url}\t{user[name]}\t{user[profile_image]}', outFile,
          '--', profile.url
        ]
        const proc = spawn(executable, args, {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }
        })
        child = proc

        const seenPosts = new Set<string>()
        const seenUrls = new Set<string>()
        let pending: MediaVariant[] = []
        let displayName: string | null = null
        let profileImage: string | null = null
        let profileSent = false
        let limitReached = false
        let diagnostic = ''
        let readOffset = 0
        let remainder = ''
        let reading = false

        const buildProfile = (): ProfilePreview | undefined => {
          if (!displayName && !profileImage) return undefined
          return {
            username: profile.username,
            displayName: displayName || profile.username,
            avatarUrl: profileImage,
            url: `https://x.com/${profile.username}`,
            platform: 'x'
          }
        }

        const emit = (status: ProfileFetchProgress['status'], extra?: { warning?: string; error?: string }): void => {
          const batch = pending
          pending = []
          const nextProfile = !profileSent ? buildProfile() : undefined
          if (nextProfile) profileSent = true
          options.onProgress({
            status,
            postCount: seenPosts.size,
            itemCount: seenUrls.size,
            limit,
            added: batch,
            ...(nextProfile ? { profile: nextProfile } : {}),
            ...extra
          })
        }

        const consumeLine = (line: string): void => {
          if (stopped || limitReached || !line.trim()) return
          const parts = line.split('\t')
          if (parts.length < 4) return
          const [tweetId, num, rawExt, rawUrl, rawName, rawAvatar] = parts
          const mediaUrl = isAllowedTwitterMediaUrl(rawUrl?.trim() ?? '')
          if (!mediaUrl || seenUrls.has(mediaUrl.href)) return

          const postKey = tweetId?.trim() || mediaUrl.href
          if (limit !== null && !seenPosts.has(postKey) && seenPosts.size >= limit) {
            limitReached = true
            killTree(proc)
            return
          }

          if (!displayName && rawName && rawName !== 'None') displayName = rawName.trim()
          if (!profileImage && rawAvatar && rawAvatar !== 'None') {
            profileImage = isAllowedTwitterMediaUrl(rawAvatar.trim())?.href ?? null
          }

          seenPosts.add(postKey)
          seenUrls.add(mediaUrl.href)

          const ext = (rawExt?.trim().toLowerCase() || 'jpg').replace(/[^a-z0-9]/g, '') || 'jpg'
          const isVideo = ['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(ext)
          const safeId = (tweetId?.trim() || String(seenUrls.size)).replace(/[^a-zA-Z0-9_-]/g, '')
          const suffix = num && num !== 'None' && num !== '1' ? `_${num.replace(/[^0-9]/g, '')}` : ''
          pending.push({
            label: `${isVideo ? 'Video' : 'Photo'} · ${ext.toUpperCase()}`,
            container: ext,
            url: mediaUrl.href,
            thumbnailUrl: isVideo ? (profileImage ?? undefined) : mediaUrl.href,
            audioUrl: null,
            height: null,
            bandwidth: null,
            codecs: '',
            estimatedSize: null,
            filename: `twitter_${profile.username}_${safeId}${suffix}.${ext}`
          })
        }

        const decoder = new StringDecoder('utf8')
        let drainChain: Promise<void> = Promise.resolve()
        let closed = false
        let timedOut = false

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
              log.warn(`failed reading twitter stream file: ${String(err)}`)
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

        const idleTimer = setTimeout(() => {
          timedOut = true
          killTree(proc)
        }, 180_000)
        const pollTimer = setInterval(() => {
          void drainFile(false)
        }, 200)

        proc.stderr.on('data', (chunk: Buffer) => {
          idleTimer.refresh()
          diagnostic = (diagnostic + chunk.toString()).slice(-4096)
        })

        proc.once('error', (error) => {
          clearTimeout(idleTimer)
          clearInterval(pollTimer)
          emit('error', { error: error.message })
          resolve()
        })

        proc.once('close', (code) => {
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
              emit('done', {
              warning: timedOut
                ? 'Stopped after Twitter/X stopped responding; showing partial results.'
                : code !== 0
                  ? `Only part of @${profile.username} could be listed (gallery-dl exited with ${code}).`
                  : undefined
            })
              resolve()
              return
            }
            if (code !== 0 && diagnostic.trim()) {
              log.warn(`gallery-dl exited with ${code} for @${profile.username}: ${diagnostic.trim().slice(-600)}`)
            }
            if (seenUrls.size === 0) {
              const cookieHint = isCookieBrowser(browser) ? explainCookieFailure(diagnostic, browser) : null
              const errorMsg = cookieHint
                ?? (!isCookieBrowser(browser)
                  ? `Twitter requires a signed-in browser session to fetch @${profile.username}. Select your logged-in browser in Options → Cookies.`
                  : `No downloadable media found for @${profile.username}. Make sure the account exists and your selected browser in Options → Cookies is signed into Twitter/X.`)
              emit('error', { error: errorMsg })
              resolve()
              return
            }
            emit('done', {
              warning: timedOut
                ? 'Stopped after Twitter/X stopped responding; showing partial results.'
                : code !== 0
                  ? `Only part of @${profile.username} could be listed (gallery-dl exited with ${code}).`
                  : undefined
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
