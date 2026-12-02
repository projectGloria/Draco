import type { DownloadTask } from './types.ts'
import { shortYouTubeUrl } from './youtube-link.ts'

/** Safe label for task surfaces; a full URL may contain passwords or signed tokens. */
export function displaySource(value: string): string {
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin
    if (url.protocol === 'magnet:') return 'Magnet link'
  } catch {
    // Damaged legacy records should not be rendered verbatim either.
  }
  return 'Download source'
}

/**
 * Exact or short canonical URL for task properties:
 * - YouTube tasks display as `https://youtu.be/<id>`.
 * - Other HTTP(S) tasks display the clean URL with any embedded userinfo stripped.
 */
export function displayTaskUrl(
  task: Pick<DownloadTask, 'url' | 'finalUrl' | 'sourceUrl' | 'youtube'>
): string {
  const canonical = task.youtube?.pageUrl ?? task.sourceUrl ?? task.url
  const shortYt = shortYouTubeUrl(canonical) ?? shortYouTubeUrl(task.url)
  if (shortYt) return shortYt

  const candidate = task.sourceUrl || task.url || task.finalUrl
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.username = ''
      parsed.password = ''
      return parsed.href
    }
    if (parsed.protocol === 'magnet:') return candidate
  } catch {
    // Fall through to safe label.
  }
  return displaySource(candidate)
}
