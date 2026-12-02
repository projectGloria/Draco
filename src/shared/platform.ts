import type { DownloadTask } from './types.ts'
import { instagramLink } from './instagram-link.ts'
import { isXPage, xPostUrl } from './x-post.ts'

export type PlatformId = 'youtube' | 'instagram' | 'x'

const YOUTUBE_HOST = /(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com)$/i
const INSTAGRAM_HOST = /(?:^|\.)(?:instagram\.com|instagr\.am|cdninstagram\.com)$/i
const X_HOST = /(?:^|\.)(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|twimg\.com)$/i

function hostOfUrl(value: string | null | undefined): string {
  if (!value) return ''
  try {
    return new URL(value).hostname
  } catch {
    return ''
  }
}

/**
 * Classifies a download task into one of the social/media channel platforms
 * shown under "Profiles / Channels" in the sidebar, or `null` for other tasks.
 */
export function taskPlatform(
  task: Pick<DownloadTask, 'url' | 'sourceUrl' | 'youtube' | 'groupFolder'>
): PlatformId | null {
  if (task.youtube) return 'youtube'

  const hosts = [hostOfUrl(task.sourceUrl), hostOfUrl(task.url)]
  for (const host of hosts) {
    if (!host) continue
    if (YOUTUBE_HOST.test(host)) return 'youtube'
    if (INSTAGRAM_HOST.test(host)) return 'instagram'
    if (X_HOST.test(host)) return 'x'
  }

  if (task.groupFolder && /^instagram(?:[\\/]|$)/i.test(task.groupFolder)) {
    return 'instagram'
  }

  return null
}

/**
 * Turns an Instagram username (`@nasa`, `nasa`), shorthand (`instagram.com/nasa`),
 * or full profile/post URL into a canonical Instagram URL.
 */
export function resolveInstagramInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) {
    return instagramLink(trimmed)?.url ?? null
  }
  if (/^(?:www\.|m\.)?instagram\.com\//i.test(trimmed)) {
    return instagramLink(`https://${trimmed}`)?.url ?? null
  }
  const handle = trimmed.replace(/^@+/, '').replace(/\/+$/, '')
  if (!handle || /\s/.test(handle)) return null
  return instagramLink(`https://www.instagram.com/${handle}/`)?.url ?? null
}

/**
 * Turns an X handle (`@nasa`, `nasa`), status shorthand (`nasa/status/123`),
 * or full x.com / twitter.com URL into a canonical X URL.
 */
export function resolveXInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) {
    const post = xPostUrl(trimmed)
    if (post) return post
    return isXPage(trimmed) ? trimmed : null
  }
  if (/^(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\//i.test(trimmed)) {
    const full = `https://${trimmed}`
    const post = xPostUrl(full)
    if (post) return post
    return isXPage(full) ? full : null
  }
  const statusMatch = /^@?([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/.*)?$/i.exec(trimmed)
  if (statusMatch) {
    return `https://x.com/${statusMatch[1]}/status/${statusMatch[2]}`
  }
  const handleMatch = /^@?([A-Za-z0-9_]{1,15})$/.exec(trimmed)
  if (handleMatch) {
    return `https://x.com/${handleMatch[1]}`
  }
  return null
}

/**
 * Turns a YouTube `@handle`, channel handle, shorthand (`youtube.com/@nasa`),
 * or full YouTube video/playlist/channel URL into a canonical YouTube URL.
 */
export function resolveYouTubeInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) {
    return YOUTUBE_HOST.test(hostOfUrl(trimmed)) ? trimmed : null
  }
  if (/^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(trimmed)) {
    const full = `https://${trimmed}`
    return YOUTUBE_HOST.test(hostOfUrl(full)) ? full : null
  }
  const handle = trimmed.replace(/^@+/, '').replace(/\/+$/, '')
  if (/^[A-Za-z0-9._-]{3,30}$/.test(handle)) {
    return `https://www.youtube.com/@${handle}`
  }
  return null
}
