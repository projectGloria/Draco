import { createHash } from 'node:crypto'
import { posix, join } from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fetchGuarded } from '../fetch-guard.ts'
import { readResponseText } from '../response-limit.ts'
import { mapConcurrent } from '../engine/concurrency.ts'
import { isPrivateHost } from '../engine/create.ts'
import { escapeWindowsDeviceName } from '../engine/naming.ts'

export interface SiteGrabOptions {
  startUrl: string
  maxDepth: number
  maxPages: number
  includeAssets: boolean
  stayOnHost: boolean
  respectRobots: boolean
}

export interface SiteResource {
  url: string
  relativePath: string
  kind: 'page' | 'asset'
  /** Points to a temporary file containing the raw downloaded HTML. */
  tmpFile?: string
}

const PAGE_BYTES_LIMIT = 5 * 1024 * 1024

/** Bounded breadth-first crawler for offline site-grabber projects. */
/**
 * How many pages are fetched at once.
 *
 * The crawl used to be strictly sequential, so a thousand-page project meant a
 * thousand round trips end to end - minutes of an unresponsive dialog spent
 * almost entirely waiting on the network. Modest on purpose: this is somebody
 * else's server, and the point is to stop wasting the latency rather than to
 * hammer it.
 */
const PAGE_CONCURRENCY = 6

export async function crawlSite(
  raw: SiteGrabOptions,
  signal?: AbortSignal
): Promise<{ resources: SiteResource[], paths: Map<string, string>, tmpDir: string }> {
  const start = secureHttpUrl(raw.startUrl)
  const options = {
    maxDepth: clamp(raw.maxDepth, 0, 5),
    maxPages: clamp(raw.maxPages, 1, 1000),
    includeAssets: raw.includeAssets !== false,
    stayOnHost: raw.stayOnHost !== false,
    respectRobots: raw.respectRobots !== false
  }
  const robots = options.respectRobots ? await loadRobots(start.origin, signal) : []
  if (blockedByRobots(start, robots)) {
    throw new Error('Blocked by robots.txt — turn off "Respect robots.txt exclusions" to crawl this page')
  }

  const startIsPrivate = isPrivateHost(start.hostname)
  const resources = new Map<string, SiteResource>()
  const redirectMap = new Map<string, string>()
  const maxResources = Math.min(10_000, options.maxPages * 50)
  const tmpDir = await mkdtemp(join(tmpdir(), 'draco-crawler-'))

  // Breadth-first, one depth at a time. Keeping the frontier as a level rather
  // than a single queue is what makes the fetches inside it safe to run
  // together: every page in a level has the same depth, so none of them can
  // change whether another belongs in it.
  const visited = new Set<string>()
  let frontier: URL[] = [start]
  visited.add(withoutHash(start))
  let startStatus: number | null = null

  try {
    for (let depth = 0; depth <= options.maxDepth && frontier.length > 0; depth++) {
      if (signal?.aborted) throw new Error('The site crawl was cancelled')

      const next = new Map<string, URL>()

      await mapConcurrent(frontier, PAGE_CONCURRENCY, async (url) => {
        if (signal?.aborted) return
        const canonical = withoutHash(url)

        // Hop-by-hop: `redirect: 'follow'` would already have connected to
        // whatever the server pointed at before the private-host / stay-on-host
        // verdict below could run against it.
        const response = await fetchGuarded(canonical, {
          headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'DracoSiteGrabber/0.1' },
          signal,
          timeoutMs: 30_000,
          allowPrivate: startIsPrivate,
          pinHost: options.stayOnHost ? start.host : undefined
        }).catch(() => null)
        if (!response) return
        try {
          if (!response.ok) {
            if (depth === 0 && startStatus === null) startStatus = response.status
            return
          }
          const final = new URL(response.url || canonical)
          if (canonical !== withoutHash(final)) {
            redirectMap.set(canonical, withoutHash(final))
          }
          if (final.host !== start.host) {
            if (options.stayOnHost || isPrivateHost(final.hostname)) return
          }
          const type = response.headers.get('content-type') ?? ''
          if (!/text\/html|application\/xhtml\+xml/i.test(type)) {
            resources.set(withoutHash(final), resourceFor(final, 'asset', start.origin))
            return
          }

          const html = await readResponseText(response, PAGE_BYTES_LIMIT).catch(() => null)
          if (html === null) return

          const tmpFile = join(tmpDir, createHash('sha1').update(final.toString()).digest('hex') + '.html')
          await writeFile(tmpFile, html, 'utf8')
          resources.set(withoutHash(final), { ...resourceFor(final, 'page', start.origin), tmpFile })

          for (const link of extractLinks(html, final)) {
            if (link.url.host !== start.host) {
              if (options.stayOnHost || isPrivateHost(link.url.hostname)) continue
            }
            if (link.kind === 'page') {
              if (depth >= options.maxDepth) continue
              const key = withoutHash(link.url)
              if (visited.has(key) || next.has(key)) continue
              if (blockedByRobots(link.url, robots)) continue
              next.set(key, link.url)
            } else if (link.kind === 'asset' && options.includeAssets) {
              if (resources.size >= maxResources) continue
              const key = withoutHash(link.url)
              // A stylesheet/asset link may point at a page already fetched.
              // Retain its saved HTML and page identity rather than downgrade it.
              if (resources.get(key)?.kind !== 'page') resources.set(key, resourceFor(link.url, 'asset', start.origin))
            }
          }
        } finally {
          await response.body?.cancel().catch(() => {})
        }
      })

      // The page budget is spent across the whole crawl, not per level.
      frontier = []
      for (const [key, url] of next) {
        if (visited.size >= options.maxPages) break
        visited.add(key)
        frontier.push(url)
      }
    }

    if (signal?.aborted) throw new Error('The site crawl was cancelled')

    if (resources.size === 0) {
      if (startStatus === 403 || startStatus === 429) {
        throw new Error(`The site refused access (HTTP ${startStatus}) — it may be protected by Cloudflare or anti-bot checks`)
      }
      if (startStatus !== null) {
        throw new Error(`Could not load the starting page (HTTP ${startStatus})`)
      }
      throw new Error('Could not load the starting page — no downloadable HTML or assets were returned')
    }

    if (options.includeAssets) {
      await discoverSubAssets(resources, start, options, signal, maxResources)
    }

    const paths = new Map([...resources.values()].map((resource) => [resource.url, resource.relativePath]))
    for (const [from, to] of redirectMap) {
      const rel = paths.get(to)
      if (rel && !paths.has(from)) paths.set(from, rel)
    }
    return { resources: [...resources.values()], paths, tmpDir }
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

export function extractLinks(html: string, base: URL): Array<{ url: URL; kind: 'page' | 'asset' }> {
  const out = new Map<string, { url: URL; kind: 'page' | 'asset' }>()
  const add = (raw: string, kind: 'page' | 'asset'): void => {
    if (out.size >= 10_000) return
    if (!raw || raw.startsWith('#') || /^(?:data|javascript|mailto|tel):/i.test(raw)) return
    try {
      const url = new URL(decodeHtml(raw), base)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return
      url.hash = ''
      const key = url.toString()
      const existing = out.get(key)
      if (!existing || kind === 'page') out.set(key, { url, kind })
    } catch {}
  }

  for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1/gi)) add(match[2], 'page')
  for (const match of html.matchAll(/<(?:img|script|source|video|audio|track|embed)\b[^>]*?\bsrc\s*=\s*(["'])(.*?)\1/gi)) add(match[2], 'asset')
  for (const match of html.matchAll(/<(?:img|source)\b[^>]*?\bsrcset\s*=\s*(["'])(.*?)\1/gi)) {
    for (const candidate of match[2].split(',')) {
      const token = candidate.trim().split(/\s+/)[0]
      if (token) add(token, 'asset')
    }
  }
  for (const match of html.matchAll(/<video\b[^>]*?\bposter\s*=\s*(["'])(.*?)\1/gi)) add(match[2], 'asset')
  for (const match of html.matchAll(/<meta\b[^>]*?\b(?:property|name)\s*=\s*(["'])(?:og:image|twitter:image)\1[^>]*?\bcontent\s*=\s*(["'])(.*?)\2/gi)) add(match[3], 'asset')
  for (const match of html.matchAll(/<meta\b[^>]*?\bcontent\s*=\s*(["'])(.*?)\1[^>]*?\b(?:property|name)\s*=\s*(["'])(?:og:image|twitter:image)\3/gi)) add(match[2], 'asset')
  for (const match of html.matchAll(/<link\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1/gi)) add(match[2], 'asset')
  for (const match of html.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)) add(match[2], 'asset')
  return [...out.values()]
}

const SUB_ASSET_BYTES_LIMIT = 2 * 1024 * 1024
const MAX_SUB_ASSET_SCANS = 40

export function extractCssLinks(css: string, base: URL): URL[] {
  const out = new Map<string, URL>()
  const add = (raw: string): void => {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#') || /^(?:data|javascript|mailto|tel):/i.test(trimmed)) return
    try {
      const url = new URL(trimmed, base)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return
      url.hash = ''
      out.set(url.toString(), url)
    } catch {}
  }

  for (const match of css.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)) add(match[2])
  for (const match of css.matchAll(/@import\s+(?:url\(\s*)?(["'])(.*?)\1/gi)) add(match[2])
  return [...out.values()]
}

export function extractJsAssetLinks(js: string, base: URL, origin: string): URL[] {
  const out = new Map<string, URL>()
  const pattern = /(["'])((?:\.\.?\/|\/)[^"'\s<>()\\]{1,180}\.(?:js|mjs|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|json|webmanifest|mp4|webm)(?:\?[^"'\s<>()\\]*)?)\1/gi
  for (const match of js.matchAll(pattern)) {
    const raw = match[2]
    try {
      const url = raw.startsWith('/') ? new URL(raw, origin) : new URL(raw, base)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
      url.hash = ''
      out.set(url.toString(), url)
    } catch {}
  }
  return [...out.values()]
}

async function discoverSubAssets(
  resources: Map<string, SiteResource>,
  start: URL,
  options: { stayOnHost: boolean },
  signal: AbortSignal | undefined,
  maxResources: number
): Promise<void> {
  const candidates = [...resources.values()]
    .filter((r) => {
      if (r.kind !== 'asset') return false
      try {
        const parsed = new URL(r.url)
        if (parsed.host !== start.host) return false
        const ext = posix.extname(parsed.pathname).toLowerCase()
        return ext === '.css' || ext === '.js' || ext === '.mjs'
      } catch {
        return false
      }
    })
    .slice(0, MAX_SUB_ASSET_SCANS)

  const startIsPrivate = isPrivateHost(start.hostname)
  await mapConcurrent(candidates, PAGE_CONCURRENCY, async (resource) => {
    if (signal?.aborted || resources.size >= maxResources) return
    const response = await fetchGuarded(resource.url, {
      headers: { 'user-agent': 'DracoSiteGrabber/0.1' },
      signal,
      timeoutMs: 20_000,
      allowPrivate: startIsPrivate,
      pinHost: options.stayOnHost ? start.host : undefined
    }).catch(() => null)
    if (!response) return
    try {
      if (!response.ok) return
      const body = await readResponseText(response, SUB_ASSET_BYTES_LIMIT).catch(() => null)
      if (!body) return
      const base = new URL(response.url || resource.url)
      const ext = posix.extname(base.pathname).toLowerCase()
      const found = ext === '.css' ? extractCssLinks(body, base) : extractJsAssetLinks(body, base, start.origin)
      for (const linkUrl of found) {
        if (resources.size >= maxResources) break
        if (linkUrl.host !== start.host) {
          if (options.stayOnHost || isPrivateHost(linkUrl.hostname)) continue
        }
        const key = withoutHash(linkUrl)
        if (!resources.has(key)) {
          resources.set(key, resourceFor(linkUrl, 'asset', start.origin))
        }
      }
    } finally {
      await response.body?.cancel().catch(() => {})
    }
  })
}

export function resourceFor(url: URL, kind: 'page' | 'asset', primaryOrigin?: string): SiteResource {
  let pathname = safePathname(url.pathname)
  if (kind === 'page' && (pathname.endsWith('/') || !posix.extname(pathname))) pathname += pathname.endsWith('/') ? 'index.html' : '.html'
  if (kind === 'asset' && pathname.endsWith('/')) pathname += 'index.bin'
  if (!pathname || pathname === '/') pathname = kind === 'page' ? '/index.html' : '/index.bin'
  if (url.search) {
    const extension = posix.extname(pathname)
    const hash = createHash('sha256').update(url.search).digest('hex').slice(0, 8)
    pathname = extension ? `${pathname.slice(0, -extension.length)}-${hash}${extension}` : `${pathname}-${hash}`
  }
  const external = primaryOrigin && url.origin !== primaryOrigin
    ? `_external/${createHash('sha256').update(url.origin).digest('hex').slice(0, 16)}/`
    : ''
  return { url: withoutHash(url), relativePath: external + pathname.replace(/^\/+/, ''), kind }
}

export function rewriteForOffline(
  html: string,
  pageUrl: URL,
  pagePath: string,
  paths: Map<string, string>
): string {
  const local = (raw: string): string => {
    try {
      if (raw.startsWith('#')) return raw
      const url = new URL(decodeHtml(raw), pageUrl)
      const hash = url.hash
      url.hash = ''
      const target = paths.get(url.toString())
      if (!target) return raw
      const relative = posix.relative(posix.dirname(pagePath), target)
      // Percent-encode local filename characters that otherwise become URL
      // syntax (spaces, #, %, quotes), then retain the original page anchor.
      const encoded = relative.split('/').map((part) => encodeURIComponent(part).replace(/'/g, '%27')).join('/')
      return (relative.startsWith('.') ? encoded : './' + encoded) + hash
    } catch {
      return raw
    }
  }

  return html
    .replace(/\b(href|src)\s*=\s*(["'])(.*?)\2/gi, (_whole, name: string, quote: string, value: string) => `${name}=${quote}${local(value)}${quote}`)
    .replace(/url\(\s*(["']?)(.*?)\1\s*\)/gi, (_whole, quote: string, value: string) => `url(${quote}${local(value)}${quote})`)
    .replace(/<(script|link)\b([^>]*)>/gi, (whole, tag: string, attrs: string) => {
      if (!/\b(?:src|href)\s*=\s*(["'])\.\.?\//i.test(attrs)) return whole
      const cleaned = attrs.replace(/\s+\bcrossorigin(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '')
      return `<${tag}${cleaned}>`
    })
}


function safePathname(pathname: string): string {
  const trailingSlash = pathname.endsWith('/')
  const safe = '/' + pathname.split('/').filter(Boolean).map((part) => {
    let decoded = part
    try { decoded = decodeURIComponent(part) } catch {}
    let safe = decoded.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 180).replace(/[. ]+$/g, '')
    safe = escapeWindowsDeviceName(safe)
    return safe && safe !== '.' && safe !== '..' ? safe : '_'
  }).join('/')
  return trailingSlash && safe !== '/' ? safe + '/' : safe
}

async function loadRobots(origin: string, signal?: AbortSignal): Promise<RobotsRule[]> {
  try {
    const response = await fetchGuarded(new URL('/robots.txt', origin), {
      headers: { 'user-agent': 'DracoSiteGrabber/0.1' }, signal, timeoutMs: 10_000
    })
    let text: string
    try {
      if (!response.ok) return []
      text = await readResponseText(response, 1_000_000)
    } finally {
      await response.body?.cancel().catch(() => {})
    }
    let applies = false
    const rules: RobotsRule[] = []
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim()
      const separator = line.indexOf(':')
      if (separator < 0) continue
      const key = line.slice(0, separator).trim().toLowerCase()
      const value = line.slice(separator + 1).trim()
      if (key === 'user-agent') {
        applies = value === '*' || value.toLowerCase().includes('dracositegrabber')
      } else if (applies && (key === 'disallow' || key === 'allow') && value.startsWith('/')) {
        // Allow was ignored entirely, so the common "Disallow: /" plus
        // "Allow: /docs/" shape blocked the whole site - including the part the
        // publisher had explicitly opened up.
        rules.push({ path: value, allow: key === 'allow' })
      }
    }
    return rules
  } catch {
    return []
  }
}

export interface RobotsRule {
  path: string
  allow: boolean
}

/**
 * The standard longest-match rule: the most specific matching path wins, and a
 * tie goes to Allow.
 */
function blockedByRobots(url: URL, rules: RobotsRule[]): boolean {
  let best: RobotsRule | null = null
  for (const rule of rules) {
    if (!url.pathname.startsWith(rule.path)) continue
    if (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) {
      best = rule
    }
  }
  return best ? !best.allow : false
}

function secureHttpUrl(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Site address must use HTTP or HTTPS')
  url.hash = ''
  return url
}

function withoutHash(url: URL): string {
  const copy = new URL(url)
  copy.hash = ''
  return copy.toString()
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(Number(value)) || min))
}

function decodeHtml(value: string): string {
  return value.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
}
