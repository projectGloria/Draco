import { clipboard } from 'electron'
import { looksDownloadable } from './clipboard-url.ts'

export { looksDownloadable } from './clipboard-url.ts'

/**
 * Clipboard inbox monitor: copied links are handed to the background preparer
 * without interrupting the user.
 *
 * There is no clipboard-change event on Windows that Electron exposes, so this
 * polls. A second is well under the time it takes anyone to switch windows and
 * costs nothing measurable.
 */

const POLL_MS = 1000

export interface ClipboardWatcherDeps {
  /** Re-read every tick: the user can turn this off while it is running. */
  enabled(): boolean
  onUrl(url: string): void
}

export class ClipboardWatcher {
  private timer: NodeJS.Timeout | null = null
  private lastSeen = ''
  private deps: ClipboardWatcherDeps

  constructor(deps: ClipboardWatcherDeps) {
    this.deps = deps
    // Seeded so whatever is already on the clipboard at launch does not read as
    // something the user just copied.
    this.lastSeen = safeRead()
  }

  start(): void {
    if (this.timer) return
    // Refresh lastSeen so URLs copied while monitoring was disabled are not
    // retroactively ingested the moment monitoring is turned back on.
    this.lastSeen = safeRead()
    this.timer = setInterval(() => this.tick(), POLL_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Called when an item is removed or dismissed from the Clipboard inbox.
   * Because Windows does not change `clipboard.readText()` when the user copies
   * the exact same URL a second time, clearing the matching clipboard entry and
   * resetting `lastSeen` allows re-copying that link to be detected immediately
   * without re-adding the dismissed item on the next poll tick.
   */
  forgetUrl(url: string, normalize?: (value: string) => string | null): void {
    const current = safeRead()
    if (!current) {
      if (this.lastSeen === url || (normalize && this.lastSeen && normalize(this.lastSeen) === url)) {
        this.lastSeen = ''
      }
      return
    }
    const matches = current === url || (normalize ? normalize(current) === url : false)
    if (!matches) return
    // Keep `lastSeen` pinned to the current clipboard text instead of wiping
    // the user's OS clipboard: the dismissed item will not be re-ingested until
    // the clipboard changes to something else.
    this.lastSeen = current
  }

  private tick(): void {
    const text = safeRead()
    if (text === this.lastSeen) return
    this.lastSeen = text

    if (!this.deps.enabled()) return
    if (looksDownloadable(text)) this.deps.onUrl(text)
  }
}

function safeRead(): string {
  try {
    return clipboard.readText().trim()
  } catch {
    return ''
  }
}
