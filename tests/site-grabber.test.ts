import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { validateHostMessage } from '../src/main/bridge/protocol.ts'
import { crawlSite, extractCssLinks, extractJsAssetLinks, extractLinks, rewriteForOffline } from '../src/main/site-grabber/crawler.ts'
import { SitePreviewServer } from '../src/main/site-grabber/preview-server.ts'
import { SiteProjectManager } from '../src/main/site-grabber/projects.ts'
import { closeDispatchers } from '../src/main/engine/http.ts'
import type { DownloadTask } from '../src/shared/types.ts'

test('extractLinks, extractCssLinks, and extractJsAssetLinks discover modern web assets', () => {
  const base = new URL('https://example.com/docs/index.html')
  const html = `
    <html>
      <head>
        <meta property="og:image" content="/og.png">
        <meta content="https://example.com/twitter.webp" name="twitter:image">
        <link rel="stylesheet" href="./app.css">
      </head>
      <body>
        <img src="./hero.png" srcset="./hero-1x.png 1x, /hero-2x.png 2x">
        <video poster="./poster.jpg"><source src="./clip.mp4"></video>
        <script type="module" src="./assets/index.js"></script>
      </body>
    </html>
  `
  const htmlUrls = extractLinks(html, base).map((entry) => entry.url.href)
  ok(htmlUrls.includes('https://example.com/og.png'))
  ok(htmlUrls.includes('https://example.com/twitter.webp'))
  ok(htmlUrls.includes('https://example.com/docs/app.css'))
  ok(htmlUrls.includes('https://example.com/docs/hero-1x.png'))
  ok(htmlUrls.includes('https://example.com/hero-2x.png'))
  ok(htmlUrls.includes('https://example.com/docs/poster.jpg'))
  ok(htmlUrls.includes('https://example.com/docs/clip.mp4'))
  ok(htmlUrls.includes('https://example.com/docs/assets/index.js'))

  const cssUrls = extractCssLinks(
    `@import "./theme.css"; body { background: url('../fonts/inter.woff2'); }`,
    new URL('https://example.com/assets/app.css')
  ).map((u) => u.href)
  deepStrictEqual(cssUrls, [
    'https://example.com/fonts/inter.woff2',
    'https://example.com/assets/theme.css'
  ])

  const jsUrls = extractJsAssetLinks(
    `import "./chunk-123.js"; const logo = "/images/logo.svg";`,
    new URL('https://example.com/assets/index.js'),
    'https://example.com'
  ).map((u) => u.href)
  deepStrictEqual(jsUrls, [
    'https://example.com/assets/chunk-123.js',
    'https://example.com/images/logo.svg'
  ])
})

test('SiteProjectManager groups cloned site pages and sub-assets as "<host> - cloned" with locked dirs', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'draco-site-grab-'))
  t.after(() => rm(work, { recursive: true, force: true }))

  const server = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"><script src="/assets/main.js"></script></head><body>Hi</body></html>')
    } else if (req.url === '/assets/app.css') {
      res.writeHead(200, { 'content-type': 'text/css' })
      res.end('body { background: url("../img/bg.png"); }')
    } else if (req.url === '/assets/main.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      res.end('import "./chunk.js"; console.log("ok");')
    } else if (req.url === '/img/bg.png' || req.url === '/assets/chunk.js') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end('ok')
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => {
    await closeDispatchers()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  })

  const addedTasks: DownloadTask[] = []
  let startedIds: string[] = []
  const managerMock = {
    add(task: DownloadTask) {
      addedTasks.push(task)
      return task
    },
    start(ids: string[]) {
      startedIds = ids
    }
  } as any

  const projects = new SiteProjectManager({
    manager: managerMock,
    downloadDir: () => work,
    load: async () => [],
    save: async () => {}
  })

  const port = (server.address() as AddressInfo).port
  const result = await projects.create({
    startUrl: `http://127.0.0.1:${port}/`,
    maxDepth: 1,
    maxPages: 10,
    includeAssets: true,
    stayOnHost: true,
    respectRobots: false,
    autoStart: true
  })

  strictEqual(result.discovered, 5)
  strictEqual(result.added, 5)
  strictEqual(addedTasks.length, 5)
  strictEqual(startedIds.length, 4)

  const pageTask = addedTasks.find((task) => task.filename === 'index.html')
  ok(pageTask)
  strictEqual(pageTask.status, 'done')
  ok(pageTask.size! > 0)

  for (const task of addedTasks) {
    strictEqual(task.groupId, `site:${result.projectId}`)
    strictEqual(task.groupName, '127.0.0.1 - cloned')
    strictEqual(task.dirLocked, true)
  }

  strictEqual(result.rootDir, join(work, 'Sites', '127.0.0.1'))
  const savedHtml = await readFile(join(result.rootDir, 'index.html'), 'utf8')
  ok(savedHtml.includes('./assets/app.css'))
})

test('crawlSite reports actionable errors on HTTP 403 and robots.txt blocks', async (t) => {
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('User-agent: *\nDisallow: /private\n')
    } else if (req.url === '/blocked') {
      res.writeHead(403, { 'content-type': 'text/html' })
      res.end('Forbidden')
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => {
    await closeDispatchers()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  })

  const port = (server.address() as AddressInfo).port
  await rejects(
    crawlSite({
      startUrl: `http://127.0.0.1:${port}/blocked`,
      maxDepth: 1,
      maxPages: 10,
      includeAssets: true,
      stayOnHost: true,
      respectRobots: true
    }),
    /refused access \(HTTP 403\)/
  )

  await rejects(
    crawlSite({
      startUrl: `http://127.0.0.1:${port}/private`,
      maxDepth: 1,
      maxPages: 10,
      includeAssets: true,
      stayOnHost: true,
      respectRobots: true
    }),
    /Blocked by robots\.txt/
  )
})

test('rewriteForOffline strips crossorigin on local assets and SitePreviewServer serves cloned sites safely', async (t) => {
  const paths = new Map<string, string>([
    ['https://example.com/assets/index.js', 'assets/index.js'],
    ['https://example.com/assets/index.css', 'assets/index.css']
  ])
  const rewritten = rewriteForOffline(
    '<script type="module" crossorigin src="/assets/index.js"></script><link rel="stylesheet" crossorigin href="/assets/index.css"><link rel="stylesheet" crossorigin href="https://fonts.example.com/f.css">',
    new URL('https://example.com/index.html'),
    'index.html',
    paths
  )
  ok(rewritten.includes('<script type="module" src="./assets/index.js"></script>'))
  ok(rewritten.includes('<link rel="stylesheet" href="./assets/index.css">'))
  ok(rewritten.includes('https://fonts.example.com/f.css'))
  ok(rewritten.indexOf('crossorigin', rewritten.indexOf('fonts.example.com') - 30) !== -1)

  const work = await mkdtemp(join(tmpdir(), 'draco-site-preview-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  await mkdir(join(work, 'assets'), { recursive: true })
  await writeFile(join(work, 'index.html'), '<h1>Hello</h1>', 'utf8')
  await writeFile(join(work, 'assets', 'app.js'), 'console.log(1)', 'utf8')

  const preview = new SitePreviewServer()
  t.after(() => preview.close())

  const url = await preview.urlFor(work, join(work, 'index.html'))
  const htmlRes = await fetch(url)
  strictEqual(htmlRes.status, 200)
  ok((htmlRes.headers.get('content-type') ?? '').includes('text/html'))
  strictEqual(await htmlRes.text(), '<h1>Hello</h1>')

  const jsRes = await fetch(new URL('./assets/app.js', url).href)
  strictEqual(jsRes.status, 200)
  ok((jsRes.headers.get('content-type') ?? '').includes('application/javascript'))
  strictEqual(await jsRes.text(), 'console.log(1)')

  const basePrefix = url.slice(0, url.lastIndexOf('/'))
  const traversalRes = await fetch(`${basePrefix}/../secret.txt`)
  ok(traversalRes.status === 403 || traversalRes.status === 404)
})

test('validateHostMessage and SiteProjectManager.createFromSnapshot handle grabPage safely', async (t) => {
  const valid = validateHostMessage({
    type: 'grabPage',
    pageUrl: 'https://example.com/app',
    pageTitle: 'App',
    html: '<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head></html>',
    cookie: 'sid=secret',
    userAgent: 'Mozilla/5.0'
  })
  strictEqual(valid.type, 'grabPage')

  throws(() => validateHostMessage({ type: 'grabPage', pageUrl: 'https://example.com', html: '' }), /Missing html/)
  throws(() => validateHostMessage({ type: 'grabPage', pageUrl: 'file:///C:/a.html', html: '<html></html>' }), /Invalid pageUrl/)

  const work = await mkdtemp(join(tmpdir(), 'draco-snapshot-'))
  t.after(() => rm(work, { recursive: true, force: true }))

  const addedTasks: DownloadTask[] = []
  let startedIds: string[] = []
  const projects = new SiteProjectManager({
    manager: {
      add(task: DownloadTask) { addedTasks.push(task); return task },
      start(ids: string[]) { startedIds = ids }
    } as any,
    downloadDir: () => work,
    load: async () => [],
    save: async () => {}
  })

  const result = await projects.createFromSnapshot({
    pageUrl: 'https://example.com/login',
    pageTitle: 'Login',
    html: '<!doctype html><html><head><link rel="stylesheet" crossorigin href="/app.css"><script src="https://cdn.other.com/lib.js"></script></head><body>Hi</body></html>',
    cookie: 'session=abc',
    userAgent: 'TestAgent'
  })

  strictEqual(result.added, 3)
  strictEqual(startedIds.length, 2)
  strictEqual(result.rootDir, join(work, 'Sites', 'example.com'))

  const pageTask = addedTasks.find((task) => task.filename === 'login.html')
  ok(pageTask)
  strictEqual(pageTask.status, 'done')

  const sameOriginAsset = addedTasks.find((task) => task.url === 'https://example.com/app.css')
  const thirdPartyAsset = addedTasks.find((task) => task.url === 'https://cdn.other.com/lib.js')
  ok(sameOriginAsset && thirdPartyAsset)
  strictEqual(sameOriginAsset.headers.cookie, 'session=abc')
  strictEqual(thirdPartyAsset.headers.cookie, undefined)

  for (const task of addedTasks) {
    strictEqual(task.groupName, 'example.com - cloned')
    strictEqual(task.dirLocked, true)
  }

  const savedHtml = await readFile(join(result.rootDir, 'login.html'), 'utf8')
  ok(savedHtml.includes('<link rel="stylesheet" href="./app.css">'))
})
