import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8'
}

/**
 * Lightweight loopback static HTTP server for viewing cloned Site Grabber
 * projects (such as Vite/React ES-module SPAs that browsers block over `file://`).
 */
export class SitePreviewServer {
  private server: Server | null = null
  private port: number | null = null
  private startPromise: Promise<number> | null = null
  private roots = new Map<string, string>()
  private rootKeys = new Map<string, string>()

  async ensureStarted(): Promise<number> {
    if (this.port !== null && this.server?.listening) return this.port
    if (this.startPromise) return this.startPromise

    this.startPromise = new Promise<number>((resolvePort, reject) => {
      const srv = createServer((req, res) => {
        void this.handleRequest(req, res)
      })
      srv.once('error', (err) => {
        this.startPromise = null
        reject(err)
      })
      srv.listen(0, '127.0.0.1', () => {
        const address = srv.address()
        const assignedPort = typeof address === 'object' && address ? address.port : 0
        this.server = srv
        this.port = assignedPort
        this.startPromise = null
        resolvePort(assignedPort)
      })
      srv.unref()
    })

    return this.startPromise
  }

  async urlFor(rootDir: string, filePath: string): Promise<string> {
    const resolvedRoot = resolve(rootDir)
    const resolvedFile = resolve(filePath)
    const normalizedRoot = resolvedRoot.toLowerCase()
    let key = this.rootKeys.get(normalizedRoot)
    if (!key) {
      key = randomBytes(12).toString('base64url')
      this.rootKeys.set(normalizedRoot, key)
      this.roots.set(key, resolvedRoot)
    }

    const rel = relative(resolvedRoot, resolvedFile)
    const posixRel = rel && !rel.startsWith('..') && !isAbsolute(rel)
      ? rel.split(sep).map(encodeURIComponent).join('/')
      : 'index.html'

    const port = await this.ensureStarted()
    return `http://127.0.0.1:${port}/${key}/${posixRel}`
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const expectedHost = this.port !== null ? `127.0.0.1:${this.port}` : null
      if (!expectedHost || req.headers.host !== expectedHost) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405)
        res.end('Method not allowed')
        return
      }
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
      const segments = parsed.pathname.replace(/^\/+/, '').split('/')
      const key = segments[0]
      const rootDir = key ? this.roots.get(key) : undefined
      if (!rootDir) {
        res.writeHead(404)
        res.end('Not found')
        return
      }

      const relParts = segments.slice(1).map((part) => {
        try { return decodeURIComponent(part) } catch { return part }
      })
      const requested = relParts.join('/') || 'index.html'
      const candidate = resolve(rootDir, requested)
      const rel = relative(rootDir, candidate)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }

      let filePath = candidate
      let info = await stat(filePath).catch(() => null)
      if (info?.isDirectory()) {
        filePath = join(filePath, 'index.html')
        info = await stat(filePath).catch(() => null)
      }
      if (!info?.isFile()) {
        res.writeHead(404)
        res.end('Not found')
        return
      }

      const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
      const total = info.size
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : null
      let start = 0
      let end = total > 0 ? total - 1 : 0
      let status = 200
      const headers: Record<string, string> = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      }

      if (rangeHeader && total > 0) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
        if (!match) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` })
          res.end()
          return
        }
        const rawStart = match[1] ? Number(match[1]) : null
        const rawEnd = match[2] ? Number(match[2]) : null
        if (rawStart === null && rawEnd !== null) {
          start = Math.max(0, total - rawEnd)
          end = total - 1
        } else {
          start = rawStart ?? 0
          end = rawEnd !== null ? Math.min(total - 1, rawEnd) : total - 1
        }
        if (start >= total || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` })
          res.end()
          return
        }
        status = 206
        headers['Content-Range'] = `bytes ${start}-${end}/${total}`
        headers['Content-Length'] = String(end - start + 1)
      } else {
        headers['Content-Length'] = String(total)
      }

      res.writeHead(status, headers)
      if (req.method === 'HEAD' || total === 0) {
        res.end()
        return
      }

      const stream = createReadStream(filePath, { start, end })
      stream.on('error', () => {
        if (!res.destroyed) res.destroy()
      })
      res.on('close', () => stream.destroy())
      stream.pipe(res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  }

  async close(): Promise<void> {
    const srv = this.server
    this.server = null
    this.port = null
    if (!srv) return
    srv.closeAllConnections?.()
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()))
  }
}
