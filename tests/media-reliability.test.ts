import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createCipheriv } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import type { AddressInfo } from 'node:net'
import { build } from 'esbuild'
import { parseMaster, parseMediaPlaylist } from '../src/main/hls/playlist-parser.ts'
import { resolveTwitterPost, tokenForTweet } from '../src/main/twitter.ts'
import { resolveSuno } from '../src/main/suno.ts'
import { createTask } from '../src/main/engine/create.ts'
import { RateLimiter } from '../src/main/engine/limiter.ts'
import { taskWorkspaceDir } from '../src/main/engine/workspace.ts'
import { closeDispatchers } from '../src/main/engine/http.ts'
import { headersForResource } from '../src/main/fetch-guard.ts'
import { downloadSubtitles } from '../src/main/media/subtitles.ts'
import { mux } from '../src/main/hls/mux.ts'
import { runSegment } from '../src/main/engine/worker.ts'
import { serveByteSourceResponse, type ByteSource } from '../src/main/media/watch-server.ts'
import { open } from 'node:fs/promises'
import { shortYouTubeUrl } from '../src/shared/youtube-link.ts'
import { displayTaskUrl } from '../src/shared/display-source.ts'

const execute = promisify(execFile)
const ffmpegPath = resolve('resources/runtime/ffmpeg.exe')

async function bundledModule(entry: string, replacements: Record<string, string>, extra = ''): Promise<any> {
  const bundle = await build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    define: { 'import.meta.env': '{}' },
    plugins: [{ name: 'isolated-media-dependencies', setup(builder) {
      builder.onLoad({ filter: /\.ts$/ }, async (args) => {
        const name = args.path.replace(/\\/g, '/').split('/').pop()!
        if (replacements[name]) return { contents: replacements[name], loader: 'ts' }
        if (extra && args.path.replace(/\\/g, '/').endsWith(entry.replace(/\\/g, '/'))) {
          return { contents: await readFile(args.path, 'utf8') + extra, loader: 'ts' }
        }
        return undefined
      })
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fake-electron' }))
      builder.onLoad({ filter: /.*/, namespace: 'fake-electron' }, () => ({ contents: `
        export const safeStorage = {
          isEncryptionAvailable: () => true,
          encryptString: value => Buffer.from(value),
          decryptString: value => value.toString()
        }`, loader: 'js' }))
    } }]
  })
  const module = { exports: {} }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}

test('modern X snowflake IDs reach the photo resolver without forwarding X cookies', async (t) => {
  const id = '1891234567890123456'
  ok(tokenForTweet(id), 'a current 19-digit post must have a syndication token')
  for (const invalid of ['', '0', '-1', '1e18', 'NaN', '123bad']) strictEqual(tokenForTweet(invalid), '')
  let requested = ''
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    requested = url.href
    strictEqual(new Headers(options.headers).get('cookie'), null)
    return Response.json({ mediaDetails: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/photo.jpg' }] })
  })
  const result = await resolveTwitterPost(`https://x.com/alice/status/${id}`, { cookie: 'private=Xsession' })
  strictEqual(new URL(requested).searchParams.get('id'), id)
  strictEqual(result?.variants[0].container, 'jpg')
  match(result!.variants[0].url, /name=orig/)
})

test('HLS audio renditions accept TYPE at any attribute position', () => {
  const variants = parseMaster('#EXTM3U\n#EXT-X-MEDIA:GROUP-ID="sound",NAME="English",URI="audio.m3u8",TYPE=AUDIO,DEFAULT=YES\n#EXT-X-STREAM-INF:BANDWIDTH=2000,AUDIO="sound"\nvideo.m3u8\n', 'https://media.test/master.m3u8')
  strictEqual(variants[0].audioUrl, 'https://media.test/audio.m3u8')
  strictEqual(variants[0].audioTracks?.[0].isDefault, true)
})

test('Suno share redirects resolve the canonical song ID before using the audio fallback', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    const response = new Response('<meta property="og:audio" content="https://cdn1.suno.ai/silence.mp3">')
    Object.defineProperty(response, 'url', { value: 'https://suno.com/song/real-song-uuid' })
    return response
  })
  const song = await resolveSuno('https://suno.com/s/share-id', undefined)
  strictEqual(song.id, 'real-song-uuid')
  strictEqual(song.variants[0].url, 'https://cdn1.suno.ai/real-song-uuid.mp3')
})

test('HLS parsing refuses documents and unsafe resource addresses before fetching', () => {
  throws(() => parseMediaPlaylist('<html>login required</html>', 'https://media.test/list'), /did not return an HLS playlist/)
  throws(() => parseMediaPlaylist('#EXTM3U\n#EXTINF:2,\nhttp://127.0.0.1/admin\n#EXT-X-ENDLIST', 'https://media.test/list'), /private network/)
  throws(() => parseMediaPlaylist('#EXTM3U\nfile:///C:/private.txt\n#EXT-X-ENDLIST', 'https://media.test/list'), /unsupported address/)
  throws(() => parseMediaPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-MAP:URI="init"\n#EXTINF:2,\npart\n#EXT-X-ENDLIST', 'https://media.test/list'), /explicit IV/)
  const encrypted = parseMediaPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key",IV=0x00000000000000000000000000000001\n#EXT-X-MAP:URI="init"\n#EXTINF:2,\npart\n#EXT-X-ENDLIST', 'https://media.test/list')
  strictEqual(encrypted.initSegment?.key?.url, 'https://media.test/key')
})

test('manifest resources receive captured credentials only on their original origin', () => {
  const headers = { Cookie: 'session=secret', Authorization: 'Bearer secret', 'X-Api-Key': 'secret', 'User-Agent': 'Draco', Range: 'bytes=0-100' }
  deepStrictEqual(headersForResource('https://media.test/part', 'https://media.test/list', headers), headers)
  deepStrictEqual(headersForResource('https://cdn.test/part', 'https://media.test/list', headers), { 'User-Agent': 'Draco', Range: 'bytes=0-100' })
})

test('rejected caption bodies are canceled and foreign caption servers receive no session secrets', async (t) => {
  let canceled = false
  t.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
    const headers = new Headers(options.headers)
    strictEqual(headers.get('cookie'), null)
    strictEqual(headers.get('authorization'), null)
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('error page')) },
      cancel() { canceled = true }
    }), { status: 503 })
  })
  const task = createTask({ url: 'https://media.test/video.mp4', dir: tmpdir(), headers: { cookie: 'secret', authorization: 'Bearer secret' }, subtitles: [{ url: 'https://captions.test/file.vtt', language: 'en', label: 'English', format: 'vtt' }] })
  const result = await downloadSubtitles(task, new RateLimiter(), 5000)
  strictEqual(result.warnings.length, 1)
  strictEqual(canceled, true)
})

test('a failed media process finishes output cleanup before reporting its failure', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'draco-process-audit-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const inputPath = join(work, 'input.ts')
  const outputPath = join(work, 'output.mp4')
  await writeFile(inputPath, 'source')
  await writeFile(outputPath, 'interrupted output')
  await rejects(mux({ ffmpegPath: join(work, 'missing-ffmpeg.exe'), inputPath, outputPath, signal: new AbortController().signal }))
  await rejects(stat(outputPath), { code: 'ENOENT' })
})

test('credential changes commit after persistence and remain isolated by server port', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'draco-credential-audit-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const credentialPath = join(work, 'credentials.json')
  const credentials = await bundledModule('src/main/credentials.ts', {
    'paths.ts': `export function getPaths() { return { credentialsFile: ${JSON.stringify(credentialPath)} } }`
  })
  await credentials.loadCredentials()
  const first = await credentials.saveCredential({ host: 'https://media.test:8443/path', username: 'alice', password: 'secret' })
  strictEqual(first.host, 'media.test:8443')
  strictEqual(credentials.resolveCredentials('https://media.test/file', ''), null)
  strictEqual(credentials.resolveCredentials('https://media.test:8443/file', '').password, 'secret')
  await rm(credentialPath)
  await mkdir(credentialPath)
  await rejects(credentials.saveCredential({ host: 'other.test', username: 'bob', password: 'secret2' }))
  await rejects(credentials.removeCredential(first.id))
  deepStrictEqual(credentials.listCredentials().map((item: any) => item.host), ['media.test:8443'])
  await rm(credentialPath, { recursive: true })
  await Promise.all([
    credentials.saveCredential({ host: 'one.test', username: 'a', password: 'p' }),
    credentials.saveCredential({ host: 'two.test', username: 'b', password: 'q' })
  ])
  deepStrictEqual(JSON.parse(await readFile(credentialPath, 'utf8')).entries.map((item: any) => item.host), ['media.test:8443', 'one.test', 'two.test'])
})

test('credentials recover a synced backup and refuse to replace unreadable saved passwords', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'draco-credential-recovery-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const path = join(work, 'credentials.json')
  const credentials = await bundledModule('src/main/credentials.ts', {
    'paths.ts': `export function getPaths() { return { credentialsFile: ${JSON.stringify(path)} } }`
  })
  await credentials.loadCredentials()
  await credentials.saveCredential({ host: 'media.test', username: 'alice', password: 'secret' })
  await writeFile(path, '{broken')
  await credentials.loadCredentials()
  strictEqual(credentials.resolveCredentials('https://media.test/file', '').password, 'secret')
  await writeFile(path + '.bak', '{also broken')
  await rejects(credentials.loadCredentials(), /saved state/)
  await rejects(credentials.saveCredential({ host: 'other.test', username: 'bob', password: 'new' }), /saved state/)
  strictEqual(await readFile(path, 'utf8'), '{broken')
})

test('FFmpeg archive disk failures reject through the pipeline', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'draco-archive-audit-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(10_000_001)))
  const tools = await bundledModule('src/main/hls/ffmpeg.ts', {
    'paths.ts': 'export function getPaths() { return {} }'
  }, '\nexport { download as downloadArchive }\n')
  await rejects(tools.downloadArchive('https://media.test/build.zip', work), /EISDIR|EPERM|EACCES/)
})

test('fragmented MP4 HLS preserves every frame and never adopts pieces without a valid identity', async (t) => {
  try { await stat(ffmpegPath) } catch { t.skip('bundled FFmpeg is unavailable'); return }
  const work = await mkdtemp(join(tmpdir(), 'draco-fmp4-audit-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const fixture = join(work, 'fixture')
  await mkdir(fixture)
  await execute(ffmpegPath, ['-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=10', '-t', '3', '-c:v', 'libx264', '-g', '10', '-sc_threshold', '0', '-f', 'hls', '-hls_time', '1', '-hls_segment_type', 'fmp4', '-hls_list_size', '0', join(fixture, 'media.m3u8')], { windowsHide: true, cwd: fixture })
  const server = createServer(async (request, response) => {
    const name = (request.url ?? '').slice(1)
    if (!/^[\w.-]+$/.test(name)) { response.writeHead(404).end(); return }
    try { response.end(await readFile(join(fixture, name))) } catch { response.writeHead(404).end() }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => { await closeDispatchers(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())) })
  const media = await bundledModule('src/main/hls/runner.ts', {
    'ffmpeg.ts': `export async function ensureFfmpeg() { return ${JSON.stringify(ffmpegPath)} }`
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/media.m3u8`
  for (const mode of ['missing', 'corrupt', 'encrypted']) {
    if (mode === 'encrypted') {
      const key = Buffer.alloc(16, 9)
      const iv = Buffer.alloc(16, 1)
      const playlistPath = join(fixture, 'media.m3u8')
      const playlist = await readFile(playlistPath, 'utf8')
      const names = ['init.mp4', ...playlist.split(/\r?\n/).filter((line) => line.endsWith('.m4s'))]
      for (const name of names) {
        const cipher = createCipheriv('aes-128-cbc', key, iv)
        await writeFile(join(fixture, name), Buffer.concat([cipher.update(await readFile(join(fixture, name))), cipher.final()]))
      }
      await writeFile(join(fixture, 'key.bin'), key)
      await writeFile(playlistPath, playlist.replace('#EXTM3U', `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${iv.toString('hex')}`))
    }
    const dir = join(work, mode)
    await mkdir(dir)
    const task = createTask({ url, dir, filename: 'film.mp4' })
    const parts = join(taskWorkspaceDir(dir, task.id), 'film.mp4.dracoparts')
    await mkdir(parts, { recursive: true })
    await writeFile(join(parts, 'video_000000.part'), 'stale recording')
    if (mode === 'corrupt') await writeFile(join(parts, '.playlist.json'), 'not valid JSON')
    let finishedError: Error | null = null
    const runner = new media.HlsRunner(task, { maxConnections: 2, retryLimit: 1, timeoutMs: 5000 }, {
      limiter: new RateLimiter(), onUpdate() {}, onFinished(_task: unknown, error: Error | null) { finishedError = error }
    })
    await runner.start()
    strictEqual(finishedError, null)
    strictEqual(task.status, 'done', task.error ?? '')
    strictEqual(task.description, '', 'the mux must succeed rather than silently preserving a raw fallback')
    strictEqual(task.filename, 'film.mp4')
    const decoded = await execute(ffmpegPath, ['-nostdin', '-hide_banner', '-i', join(dir, task.filename), '-map', '0:v', '-f', 'null', '-'], { windowsHide: true })
    match(decoded.stderr, /frame=\s*30\b/)
  }
})

test('enhanced YouTube HLS merges a direct Opus track without changing its packets', async (t) => {
  try { await stat(ffmpegPath) } catch { t.skip('bundled FFmpeg is unavailable'); return }
  const work = await mkdtemp(join(tmpdir(), 'draco-hybrid-hls-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  await execute(ffmpegPath, ['-y', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=orange:s=64x64:r=10',
    '-t', '3', '-c:v', 'libx264', '-g', '10', '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0', join(work, 'video.m3u8')], { windowsHide: true })
  const audioPath = join(work, 'audio.webm')
  await execute(ffmpegPath, ['-y', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '3', '-c:a', 'libopus', audioPath], { windowsHide: true })
  const server = createServer(async (request, response) => {
    const name = (request.url ?? '').slice(1)
    if (!/^[\w.-]+$/.test(name)) { response.writeHead(404).end(); return }
    try { response.end(await readFile(join(work, name))) } catch { response.writeHead(404).end() }
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(async () => { await closeDispatchers(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const media = await bundledModule('src/main/hls/runner.ts', {
    'ffmpeg.ts': `export async function ensureFfmpeg() { return ${JSON.stringify(ffmpegPath)} }`
  })
  const task = createTask({ url: base + '/expired.m3u8', kind: 'hls', dir: work, filename: 'result.mkv',
    audioUrl: base + '/expired.webm', youtube: { pageUrl: 'https://youtube.com/watch?v=fixture', videoFormatId: '616', audioFormatId: '251' } })
  const refreshed: string[] = []
  let failure: Error | null = null
  const runner = new media.HlsRunner(task, { maxConnections: 2, retryLimit: 1, timeoutMs: 5000 }, {
    limiter: new RateLimiter(), onUpdate() {}, onFinished(_task: unknown, error: Error | null) { failure = error },
    async refreshYouTube(target: typeof task, force: boolean) {
      const audio = target.youtube?.role === 'audio'
      refreshed.push(`${audio ? 'audio' : 'video'}:${force}`)
      return base + (audio ? '/audio.webm' : '/video.m3u8')
    }
  })
  await runner.start()
  strictEqual(failure, null)
  strictEqual(task.status, 'done', task.error ?? '')
  deepStrictEqual(refreshed, ['video:false', 'audio:false'])
  const result = join(work, task.filename)
  const decoded = await execute(ffmpegPath, ['-nostdin', '-hide_banner', '-i', result, '-map', '0:v', '-f', 'null', '-'], { windowsHide: true })
  match(decoded.stderr, /frame=\s*30\b/)
  match(decoded.stderr, /Audio: opus/)
  const hash = async (path: string) => (await execute(ffmpegPath, ['-nostdin', '-v', 'error', '-i', path,
    '-map', '0:a', '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-'], { windowsHide: true })).stdout
  strictEqual(await hash(result), await hash(audioPath))
})

test('Best available DASH saves the highest rendition as one video track', async (t) => {
  try { await stat(ffmpegPath) } catch { t.skip('bundled FFmpeg is unavailable'); return }
  const work = await mkdtemp(join(tmpdir(), 'draco-dash-audit-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const fixture = join(work, 'fixture')
  await mkdir(fixture)
  await execute(ffmpegPath, ['-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=10', '-t', '3', '-map', '0:v', '-map', '0:v', '-s:v:0', '32x32', '-s:v:1', '64x64', '-c:v', 'libx264', '-g', '10', '-sc_threshold', '0', '-f', 'dash', '-seg_duration', '1', join(fixture, 'media.mpd')], { windowsHide: true, cwd: fixture })
  const server = createServer(async (request, response) => {
    const name = (request.url ?? '').slice(1)
    if (!/^[\w.-]+$/.test(name)) { response.writeHead(404).end(); return }
    try { response.end(await readFile(join(fixture, name))) } catch { response.writeHead(404).end() }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => { await closeDispatchers(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())) })
  const media = await bundledModule('src/main/dash/runner.ts', {
    'ffmpeg.ts': `export async function ensureFfmpeg() { return ${JSON.stringify(ffmpegPath)} }`
  })
  const task = createTask({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/media.mpd`, dir: work, filename: 'film.mp4' })
  let finishedError: Error | null = null
  const runner = new media.MpdRunner(task, {
    limiter: new RateLimiter(), maxConnections: 2, minSplitSize: 1024, retryLimit: 1, timeoutMs: 5000, proxyUrl: null,
    onUpdate() {}, onFinished(_task: unknown, error: Error | null) { finishedError = error }
  })
  await runner.start()
  strictEqual(finishedError, null)
  strictEqual(task.status, 'done', task.error ?? '')
  const decoded = await execute(ffmpegPath, ['-nostdin', '-hide_banner', '-i', join(work, task.filename), '-map', '0:v', '-f', 'null', '-'], { windowsHide: true })
  const input = decoded.stderr.split('Stream mapping:')[0]
  strictEqual((input.match(/Stream #0:\d+/g) ?? []).length, 1)
  match(input, /64x64/)
  match(decoded.stderr, /frame=\s*30\b/)
})

test('DASH media socket stalls end in error within the configured network timeout', async (t) => {
  try { await stat(ffmpegPath) } catch { t.skip('bundled FFmpeg is unavailable'); return }
  const work = await mkdtemp(join(tmpdir(), 'draco-dash-stall-audit-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const manifest = '<MPD type="static" mediaPresentationDuration="PT1S" minBufferTime="PT1S" profiles="urn:mpeg:dash:profile:isoff-live:2011"><Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="0" bandwidth="1000" width="64" height="64" codecs="avc1.64000a"><SegmentTemplate timescale="1" duration="1" initialization="init.mp4" media="chunk-$Number$.m4s"/></Representation></AdaptationSet></Period></MPD>'
  const server = createServer((request, response) => {
    if (request.url === '/media.mpd') response.end(manifest)
    else { response.writeHead(200); response.flushHeaders() }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => { await closeDispatchers(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())) })
  const media = await bundledModule('src/main/dash/runner.ts', {
    'ffmpeg.ts': `export async function ensureFfmpeg() { return ${JSON.stringify(ffmpegPath)} }`
  })
  const task = createTask({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/media.mpd`, dir: work, filename: 'film.mp4' })
  const runner = new media.MpdRunner(task, {
    limiter: new RateLimiter(), maxConnections: 2, minSplitSize: 1024, retryLimit: 1, timeoutMs: 100, proxyUrl: null,
    onUpdate() {}, onFinished() {}
  })
  const watchdog = setTimeout(() => { void runner.pause() }, 5000)
  try {
    await runner.start()
    strictEqual(task.status, 'error', 'a stalled engine must fail rather than requiring the watchdog to stop it')
  } finally {
    clearTimeout(watchdog)
    if (runner.running) await runner.pause()
  }
})

test('HLS pieces back off on 429 without spending the retry budget, and shed a connection', async (t) => {
  let refusals = 6
  let requests = 0
  const server = createServer((request, response) => {
    requests++
    if (request.url === '/always-busy.ts') { response.writeHead(429, { 'retry-after': '0' }).end(); return }
    if (refusals > 0) { refusals--; response.writeHead(429, { 'retry-after': '0' }).end(); return }
    response.end(Buffer.alloc(188, 0x47))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => { await closeDispatchers(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())) })
  const media = await bundledModule('src/main/hls/runner.ts', {
    'ffmpeg.ts': 'export async function ensureFfmpeg() { return "ffmpeg" }'
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const task = createTask({ url: base + '/media.m3u8', kind: 'hls', dir: tmpdir(), filename: 'film.mp4' })
  // retryLimit 1: before the fix the first 429 was the piece's only attempt.
  const runner = new media.HlsRunner(task, { maxConnections: 4, retryLimit: 1, timeoutMs: 5000 }, {
    limiter: new RateLimiter(), onUpdate() {}, onFinished() {}
  })
  runner.connectionCap = 4
  runner.active.set(0, { bytes: 0 })
  runner.active.set(1, { bytes: 0 })
  const chunks: Buffer[] = []
  const sink = { reset() { chunks.length = 0 }, write(chunk: Buffer) { chunks.push(chunk) } }
  const received = await runner.transfer(base + '/piece.ts', null, 0, sink)
  strictEqual(received, 188)
  strictEqual(requests, 7, 'six refusals then one success')
  ok(runner.connectionCap < 4, 'a 429 must lower the connection ceiling')
  ok(runner.connectionCap >= 1)

  await rejects(runner.transfer(base + '/always-busy.ts', null, 0, sink), /Segment failed after 1 attempts: Server refused another connection \(429\)/)
})

test('HLS parser preserves #EXT-X-DISCONTINUITY on the following segment', () => {
  const parsed = parseMediaPlaylist(
    '#EXTM3U\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:3.0,\nseg1.ts\n#EXT-X-ENDLIST\n',
    'https://media.test/list.m3u8'
  )
  strictEqual(parsed.segments.length, 2)
  strictEqual(parsed.segments[0].discontinuity, undefined)
  strictEqual(parsed.segments[1].discontinuity, true)
})

test('mux remuxes a local .m3u8 HLS playlist with .part segments and discontinuity', async (t) => {
  try { await stat(ffmpegPath) } catch { t.skip('bundled FFmpeg is unavailable'); return }
  const work = await mkdtemp(join(tmpdir(), 'draco-hls-mux-'))
  t.after(() => rm(work, { recursive: true, force: true }))

  const part0 = join(work, 'video_000000.part')
  const part1 = join(work, 'video_000001.part')
  await execute(ffmpegPath, [
    '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libx264', '-t', '1', '-f', 'mpegts', part0
  ])
  await execute(ffmpegPath, [
    '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1',
    '-c:v', 'libx264', '-t', '1', '-f', 'mpegts', part1
  ])

  const playlist = join(work, '.video.m3u8')
  await writeFile(
    playlist,
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:1',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:1.000000,',
      'video_000000.part',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:1.000000,',
      'video_000001.part',
      '#EXT-X-ENDLIST'
    ].join('\n') + '\n',
    'utf8'
  )

  const output = join(work, 'out.mp4')
  await mux({
    ffmpegPath,
    inputPath: playlist,
    inputIsHlsPlaylist: true,
    outputPath: output,
    signal: new AbortController().signal
  })

  const info = await stat(output)
  ok(info.size > 0)
  const decoded = await execute(ffmpegPath, ['-v', 'error', '-i', output, '-f', 'null', '-'])
  strictEqual(decoded.stderr.trim(), '')
})

test('shortYouTubeUrl and displayTaskUrl format YouTube links and strip credentials', () => {
  strictEqual(shortYouTubeUrl('https://www.youtube.com/watch?v=ls2YVciV-CM&t=12'), 'https://youtu.be/ls2YVciV-CM')
  strictEqual(shortYouTubeUrl('https://example.com/file.zip'), null)
  strictEqual(
    displayTaskUrl({
      url: 'https://rr1---sn.googlevideo.com/videoplayback?expire=999',
      finalUrl: 'https://rr1---sn.googlevideo.com/videoplayback?expire=999',
      sourceUrl: 'https://www.youtube.com/watch?v=ls2YVciV-CM',
      youtube: { pageUrl: 'https://www.youtube.com/watch?v=ls2YVciV-CM', videoFormatId: '137' }
    }),
    'https://youtu.be/ls2YVciV-CM'
  )
  strictEqual(
    displayTaskUrl({
      url: 'https://user:secret@cdn.example.com/archive.zip?token=1',
      finalUrl: 'https://cdn.example.com/archive.zip?token=1'
    }),
    'https://cdn.example.com/archive.zip?token=1'
  )
})

test('runSegment recovers from a stalled connection and resumes from committed bytes', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'draco-stall-retry-'))
  t.after(() => rm(work, { recursive: true, force: true }))

  const payload = Buffer.alloc(64 * 1024, 0x61)
  let requestCount = 0
  let stalledSocket: any = null
  const server = createServer((request, response) => {
    requestCount++
    const range = request.headers.range
    if (requestCount === 1) {
      response.writeHead(206, {
        'content-range': `bytes 0-${payload.length - 1}/${payload.length}`,
        'content-length': String(payload.length),
        etag: '"v1"'
      })
      response.write(payload.subarray(0, 16 * 1024))
      stalledSocket = response.socket
      return
    }
    const start = range ? Number(/^bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0
    const slice = payload.subarray(start)
    response.writeHead(206, {
      'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      'content-length': String(slice.length),
      etag: '"v1"'
    })
    response.end(slice)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => {
    stalledSocket?.destroy()
    await closeDispatchers()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  })

  const file = join(work, 'out.bin')
  const fh = await open(file, 'w+')
  t.after(() => fh.close().catch(() => {}))

  const seg = { start: 0, end: payload.length - 1, position: 0, active: true }
  await runSegment(seg, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/file.bin`,
    headers: {},
    fh,
    limiter: new RateLimiter(),
    timeoutMs: 5000,
    retryLimit: 3,
    exponentialBackoff: false,
    expectedSize: payload.length,
    expectedEtag: '"v1"',
    useRanges: true,
    signal: new AbortController().signal,
    writeBufferBytes: 8 * 1024,
    onBytes() {}
  })

  strictEqual(seg.position, payload.length)
  ok(requestCount >= 2, 'must retry after stall timeout')
  const written = await readFile(file)
  deepStrictEqual(written, payload)
})

test('serveByteSourceResponse rejects far-ahead tail probes immediately on non-resumable streams', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'draco-watch-tail-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const file = join(work, 'video.mp4')
  const prefix = Buffer.alloc(1024, 0x42)
  await writeFile(file, prefix)

  const total = 20 * 1024 * 1024
  const source: ByteSource = {
    filePath: async () => file,
    totalSize: async () => total,
    availableBytesAt: async (offset) => (offset < prefix.length ? prefix.length - offset : 0),
    mimeType: () => 'video/mp4',
    canPrioritize: () => false,
    contiguousFromStart: async () => prefix.length
  }

  const startedAt = Date.now()
  const tailRes = await serveByteSourceResponse(
    source,
    new Request('http://127.0.0.1/stream/test', { headers: { range: `bytes=${total - 4096}-${total - 1}` } }),
    () => true
  )
  strictEqual(tailRes.status, 416)
  ok(Date.now() - startedAt < 1000, 'far-ahead tail probe must not block for 45s')

  const headRes = await serveByteSourceResponse(
    source,
    new Request('http://127.0.0.1/stream/test', { headers: { range: 'bytes=0-1023' } }),
    () => false
  )
  strictEqual(headRes.status, 206)
  const body = Buffer.from(await headRes.arrayBuffer())
  deepStrictEqual(body, prefix)
})
