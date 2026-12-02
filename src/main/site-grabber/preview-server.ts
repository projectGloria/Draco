import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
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
    const key = createHash('sha1').update(resolvedRoot.toLowerCase()).digest('hex').slice(0, 12)
    this.roots.set(key, resolvedRoot)

    const rel = relative(resolvedRoot, resolvedFile)
    const posixRel = rel && !rel.startsWith('..') && !isAbsolute(rel)
      ? rel.split(sep).map(encodeURIComponent).join('/')
      : 'index.html'

    const port = await this.ensureStarted()
    return `http://127.0.0.1:${port}/${key}/${posixRel}`
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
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

      const data = await readFile(filePath)
      const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(data.length),
        'Cache-Control': 'no-store'
      })
      res.end(req.method === 'HEAD' ? undefined : data)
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
