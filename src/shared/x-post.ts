const X_HOST_PATTERN = /^(?:www\.|mobile\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com)$/i
const X_PATH_PATTERN = /^\/(?:([A-Za-z0-9_]{1,15}|i)(?:\/web)?)\/status\/(\d+)(?:\/|$)/i
const X_RESERVED = new Set([
  'home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings',
  'compose', 'login', 'logout', 'signup', 'tos', 'privacy', 'intent',
  'hashtag', 'lists', 'bookmarks', 'communities', 'share'
])
const X_PROFILE_TABS = new Set(['media', 'with_replies', 'likes', 'highlights'])

export interface XProfileLink {
  username: string
  url: string
}

/** Recognizes a Twitter/X user profile URL (and its media/replies/likes tabs). */
export function xProfileUrl(value: unknown): XProfileLink | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (!X_HOST_PATTERN.test(url.hostname)) return null
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length === 0 || parts.length > 2) return null
    const handle = parts[0]
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle) || X_RESERVED.has(handle.toLowerCase())) return null
    if (parts.length === 2 && !X_PROFILE_TABS.has(parts[1].toLowerCase())) return null
    return { username: handle, url: `https://x.com/${handle}/media` }
  } catch {
    return null
  }
}

/** Only a single X/Twitter status can be resolved as one post. */
export function xPostUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (!X_HOST_PATTERN.test(url.hostname)) return null
    const match = X_PATH_PATTERN.exec(url.pathname)
    if (!match) return null
    return `https://x.com/${match[1]}/status/${match[2]}`
  } catch {
    return null
  }
}

export function xStatusId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (!X_HOST_PATTERN.test(url.hostname)) return null
    const match = X_PATH_PATTERN.exec(url.pathname)
    return match ? match[2] : null
  } catch {
    return null
  }
}

export function isXPage(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    return X_HOST_PATTERN.test(new URL(value).hostname)
  } catch {
    return false
  }
}

