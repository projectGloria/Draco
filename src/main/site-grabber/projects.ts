import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import type { SiteGrabOptions, SiteGrabProject, SiteGrabResult } from '../../shared/types.ts'
import { createTask, isPrivateHost, validateUrl } from '../engine/create.ts'
import type { DownloadManager } from '../engine/manager.ts'
import { sanitizeFilename } from '../engine/naming.ts'
import { crawlSite, extractLinks, resourceFor, rewriteForOffline } from './crawler.ts'

const SCHEDULE_TICK_MS = 5 * 60_000

export interface SiteProjectDeps {
  manager: DownloadManager
  downloadDir(): string
  load(): Promise<SiteGrabProject[]>
  save(projects: SiteGrabProject[]): Promise<void>
}

export class SiteProjectManager {
  private projects: SiteGrabProject[] = []
  /** Running crawls, so they can be cancelled on quit or on removal. */
  private running = new Map<string, AbortController>()
  private timer: NodeJS.Timeout | null = null
  private deps: SiteProjectDeps

  constructor(deps: SiteProjectDeps) {
    this.deps = deps
  }

  async start(): Promise<void> {
    this.projects = await this.deps.load()
    if (!this.timer) {
      this.timer = setInterval(() => void this.runDue(), SCHEDULE_TICK_MS)
      this.timer.unref?.()
    }
    void this.runDue()
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    // A crawl in flight would otherwise keep fetching pages through shutdown.
    for (const controller of this.running.values()) controller.abort()
  }

  list(): SiteGrabProject[] {
    return this.projects.map((project) => ({ ...project, options: { ...project.options }, knownUrls: [...project.knownUrls] }))
  }

  private uniqueRootDir(hostname: string, projectId: string): string {
    const base = join(this.deps.downloadDir(), 'Sites', sanitizeFilename(hostname, 'site'))
    const inUse = this.projects.some((candidate) => candidate.rootDir.toLowerCase() === base.toLowerCase())
    return inUse ? `${base}-${projectId.slice(0, 8)}` : base
  }

  async create(options: SiteGrabOptions): Promise<SiteGrabResult> {
    const startUrl = validateUrl(options.startUrl)
    const parsed = new URL(startUrl)
    const id = randomUUID()
    const project: SiteGrabProject = {
      id,
      name: parsed.hostname,
      options: normalizeOptions({ ...options, startUrl }),
      rootDir: this.uniqueRootDir(parsed.hostname, id),
      knownUrls: [],
      createdAt: Date.now(),
      lastRunAt: null,
      lastError: null
    }
    this.projects.push(project)
    await this.persist()
    try {
      return await this.run(project.id)
    } catch (error) {
      if (project.knownUrls.length === 0) {
        this.projects = this.projects.filter((candidate) => candidate.id !== project.id)
        await this.persist().catch(() => {})
      }
      throw error
    }
  }

  /**
   * Saves a browser-captured DOM snapshot (plus its discovered assets) as a
   * cloned site project without re-crawling the starting URL from Node.
   */
  async createFromSnapshot(input: {
    pageUrl: string
    pageTitle?: string
    html: string
    cookie?: string
    userAgent?: string
  }): Promise<SiteGrabResult> {
    const startUrl = validateUrl(input.pageUrl)
    const parsed = new URL(startUrl)
    const id = randomUUID()
    const project: SiteGrabProject = {
      id,
      name: parsed.hostname,
      options: normalizeOptions({
        startUrl,
        maxDepth: 0,
        maxPages: 1,
        includeAssets: true,
        stayOnHost: false,
        respectRobots: false,
        autoStart: true
      }),
      rootDir: this.uniqueRootDir(parsed.hostname, id),
      knownUrls: [],
      createdAt: Date.now(),
      lastRunAt: null,
      lastError: null
    }
    this.projects.push(project)
    await this.persist()

    try {
      const groupId = `site:${project.id}`
      const groupName = `${project.name} - cloned`
      const pageResource = resourceFor(parsed, 'page', parsed.origin)
      const startPrivate = isPrivateHost(parsed.hostname)

      const seenAssets = new Set<string>()
      const assets: ReturnType<typeof resourceFor>[] = []
      for (const link of extractLinks(input.html, parsed)) {
        if (link.kind !== 'asset') continue
        if (!startPrivate && isPrivateHost(link.url.hostname)) continue
        const res = resourceFor(link.url, 'asset', parsed.origin)
        if (seenAssets.has(res.url)) continue
        seenAssets.add(res.url)
        assets.push(res)
        if (assets.length >= 500) break
      }

      const paths = new Map<string, string>([
        [pageResource.url, pageResource.relativePath],
        ...assets.map((asset) => [asset.url, asset.relativePath] as const)
      ])

      const target = join(project.rootDir, pageResource.relativePath)
      await mkdir(dirname(target), { recursive: true })
      const rewritten = rewriteForOffline(input.html, parsed, pageResource.relativePath, paths)
      await writeFile(target, rewritten, 'utf8')
      const pageBytes = Buffer.byteLength(rewritten, 'utf8')

      const pageTask = createTask({
        url: pageResource.url,
        sourceUrl: startUrl,
        groupId,
        groupName,
        dir: join(project.rootDir, dirname(pageResource.relativePath)),
        dirLocked: true,
        filename: basename(pageResource.relativePath),
        description: `Site project: ${project.name}`
      })
      pageTask.status = 'done'
      pageTask.size = pageBytes
      pageTask.received = pageBytes
      pageTask.completedAt = Date.now()
      this.deps.manager.add(pageTask, false)

      const ids: string[] = []
      for (const asset of assets) {
        const sameOrigin = new URL(asset.url).origin === parsed.origin
        const task = createTask({
          url: asset.url,
          sourceUrl: startUrl,
          groupId,
          groupName,
          dir: join(project.rootDir, dirname(asset.relativePath)),
          dirLocked: true,
          filename: basename(asset.relativePath),
          description: `Site project: ${project.name}`,
          headers: {
            referer: startUrl,
            ...(input.userAgent ? { userAgent: input.userAgent } : {}),
            ...(sameOrigin && input.cookie ? { cookie: input.cookie } : {})
          }
        })
        this.deps.manager.add(task, false)
        ids.push(task.id)
      }

      project.knownUrls = [pageResource.url, ...assets.map((a) => a.url)].slice(-10_000)
      project.lastRunAt = Date.now()
      project.lastError = null
      await this.persist()
      if (ids.length > 0) this.deps.manager.start(ids)

      return {
        discovered: 1 + assets.length,
        added: 1 + assets.length,
        rootDir: project.rootDir,
        projectId: project.id
      }
    } catch (error) {
      if (project.knownUrls.length === 0) {
        this.projects = this.projects.filter((candidate) => candidate.id !== project.id)
        await this.persist().catch(() => {})
      }
      throw error
    }
  }

  async run(id: string): Promise<SiteGrabResult> {
    const project = this.projects.find((candidate) => candidate.id === id)
    if (!project) throw new Error('That site project no longer exists')
    if (this.running.has(id)) throw new Error('That site project is already running')
    const controller = new AbortController()
    this.running.set(id, controller)

    try {
      const { resources, paths, tmpDir } = await crawlSite(project.options, controller.signal)
      const known = new Set(project.knownUrls)
      const fresh = resources.filter((resource) => !known.has(resource.url))
      const freshSet = new Set(fresh.map((resource) => resource.url))
      const groupId = `site:${project.id}`
      const groupName = `${project.name} - cloned`
      const ids: string[] = []
      const pageSizes = new Map<string, number>()
      try {
        // Pages were already fetched for discovery. Write those bytes directly
        // after the crawler rewrites known links to local relative paths; fetching
        // them again as ordinary tasks would waste bandwidth and leave an online-
        // only copy whose links still point back at the site.
        for (const resource of resources.filter((candidate) => candidate.kind === 'page')) {
          if (controller.signal.aborted) throw new Error('The site crawl was cancelled')
          const target = join(project.rootDir, resource.relativePath)
          await mkdir(dirname(target), { recursive: true })
          if (resource.tmpFile) {
            const html = await readFile(resource.tmpFile, 'utf8')
            const rewritten = rewriteForOffline(html, new URL(resource.url), resource.relativePath, paths)
            await writeFile(target, rewritten, 'utf8')
            pageSizes.set(resource.url, Buffer.byteLength(rewritten, 'utf8'))
            await rm(resource.tmpFile).catch(() => {})
          }
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      }

      for (const resource of fresh.filter((candidate) => candidate.kind === 'page' && freshSet.has(candidate.url))) {
        if (controller.signal.aborted) throw new Error('The site crawl was cancelled')
        const bytes = pageSizes.get(resource.url) ?? 0
        const task = createTask({
          url: resource.url,
          sourceUrl: project.options.startUrl,
          groupId,
          groupName,
          dir: join(project.rootDir, dirname(resource.relativePath)),
          dirLocked: true,
          filename: basename(resource.relativePath),
          description: `Site project: ${project.name}`
        })
        task.status = 'done'
        task.size = bytes
        task.received = bytes
        task.completedAt = Date.now()
        this.deps.manager.add(task, false)
      }

      for (const resource of fresh.filter((candidate) => candidate.kind === 'asset')) {
        if (controller.signal.aborted) throw new Error('The site crawl was cancelled')
        const task = createTask({
          url: resource.url,
          sourceUrl: project.options.startUrl,
          groupId,
          groupName,
          dir: join(project.rootDir, dirname(resource.relativePath)),
          dirLocked: true,
          filename: basename(resource.relativePath),
          description: `Site project: ${project.name}`
        })
        this.deps.manager.add(task, false)
        ids.push(task.id)
      }
      if (controller.signal.aborted) throw new Error('The site crawl was cancelled')
      for (const resource of fresh) known.add(resource.url)
      project.knownUrls = [...known].slice(-10_000)
      project.lastRunAt = Date.now()
      project.lastError = null
      await this.persist()
      if (controller.signal.aborted) throw new Error('The site crawl was cancelled')
      if (project.options.autoStart && ids.length > 0) this.deps.manager.start(ids)
      return { discovered: resources.length, added: fresh.length, rootDir: project.rootDir, projectId: project.id }
    } catch (error) {
      project.lastRunAt = Date.now()
      project.lastError = error instanceof Error ? error.message : String(error)
      await this.persist()
      throw error
    } finally {
      this.running.delete(id)
    }
  }

  async remove(id: string): Promise<void> {
    // Cancel rather than refuse. A crawl can take minutes, and "wait for it to
    // finish" is not an answer when finishing is exactly what the user no
    // longer wants; the run cleans up after itself on the way out.
    this.running.get(id)?.abort()
    this.projects = this.projects.filter((project) => project.id !== id)
    await this.persist()
  }

  private async runDue(): Promise<void> {
    const now = Date.now()
    for (const project of this.projects) {
      const hours = project.options.scheduleHours
      if (!hours || this.running.has(project.id)) continue
      if (project.lastRunAt !== null && now - project.lastRunAt < hours * 3_600_000) continue
      void this.run(project.id).catch(() => {})
    }
  }

  private persist(): Promise<void> {
    return this.deps.save(this.projects)
  }
}

function normalizeOptions(options: SiteGrabOptions): SiteGrabOptions {
  return {
    startUrl: options.startUrl,
    maxDepth: Math.min(5, Math.max(0, Math.round(Number(options.maxDepth)) || 0)),
    maxPages: Math.min(1000, Math.max(1, Math.round(Number(options.maxPages)) || 100)),
    includeAssets: options.includeAssets !== false,
    stayOnHost: options.stayOnHost !== false,
    respectRobots: options.respectRobots !== false,
    autoStart: options.autoStart === true,
    scheduleHours: typeof options.scheduleHours === 'number' && Number.isFinite(options.scheduleHours) && options.scheduleHours >= 1
      ? Math.min(24 * 30, Math.round(options.scheduleHours))
      : null
  }
}
