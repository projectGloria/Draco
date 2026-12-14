import { create } from 'zustand'
import { instagramLink } from '@shared/instagram-link'
import { xProfileUrl } from '@shared/x-post'
import type { PlatformId } from '@shared/platform'
import type {
  MediaVariant,
  ProfileFetchProgress,
  ProfilePreview
} from '@shared/types'
import { looksLikePlaylistInput } from '../lib/format'

export const DEFAULT_PROFILE_LIMIT = 25

export interface ProfileSession {
  key: string
  platform: PlatformId
  url: string
  profile: ProfilePreview
  sessionId: string | null
  limit: number | null
  status: 'idle' | 'fetching' | 'done' | 'stopped' | 'error'
  postCount: number
  variants: MediaVariant[]
  selected: Set<number>
  warning: string | null
  error: string | null
  updatedAt: number
}

interface ProfileStore {
  sessions: Record<string, ProfileSession>
  ensureStarted(url: string, initialProfile?: ProfilePreview): void
  startFetch(url: string, limit: number | null, initialProfile?: ProfilePreview): void
  stopFetch(key: string): void
  removeSession(key: string): void
  setSelected(key: string, next: Set<number>): void
  applyProgress(event: ProfileFetchProgress): void
}

const STORAGE_KEY = 'draco.profileSessions.v1'
const MAX_PERSISTED_SESSIONS = 40
const MAX_PERSISTED_VARIANTS = 500

const sessionToKey = new Map<string, string>()
const buffered = new Map<string, ProfileFetchProgress[]>()
const requestTokens = new Map<string, number>()
let listenerInstalled = false

export function profilePlatformForUrl(url: string): PlatformId | null {
  if (instagramLink(url)?.kind === 'profile') return 'instagram'
  if (xProfileUrl(url)) return 'x'
  if (looksLikePlaylistInput(url)) return 'youtube'
  return null
}

function youtubeSessionIdentity(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const list = parsed.searchParams.get('list')
    if (list) return `list:${list.toLowerCase()}`
    const handleMatch = /^\/@([^/?#]+)/.exec(parsed.pathname)
    if (handleMatch?.[1]) return `@${decodeURIComponent(handleMatch[1]).toLowerCase()}`
    const channelMatch = /^\/(channel|c|user)\/([^/?#]+)/i.exec(parsed.pathname)
    if (channelMatch?.[1] && channelMatch?.[2]) {
      return `${channelMatch[1].toLowerCase()}:${decodeURIComponent(channelMatch[2]).toLowerCase()}`
    }
    return `${parsed.hostname}${parsed.pathname}`.toLowerCase().replace(/\/+$/, '')
  } catch {
    return rawUrl.toLowerCase()
  }
}

export function profileSessionKey(url: string): string {
  const ig = instagramLink(url)
  if (ig?.kind === 'profile') return `instagram:${ig.name.toLowerCase()}`
  const x = xProfileUrl(url)
  if (x) return `x:${x.username.toLowerCase()}`
  if (looksLikePlaylistInput(url)) return `youtube:${youtubeSessionIdentity(url)}`
  return url.toLowerCase()
}

function defaultProfile(url: string, initial?: ProfilePreview): ProfilePreview {
  const ig = instagramLink(url)
  if (ig?.kind === 'profile') {
    return {
      username: initial?.username || ig.name,
      displayName: initial?.displayName || ig.name,
      avatarUrl: initial?.avatarUrl ?? null,
      url: initial?.url || ig.url,
      platform: 'instagram'
    }
  }
  const x = xProfileUrl(url)
  if (x) {
    return {
      username: initial?.username || x.username,
      displayName: initial?.displayName || x.username,
      avatarUrl: initial?.avatarUrl ?? null,
      url: `https://x.com/${x.username}`,
      platform: 'x'
    }
  }
  const ytIdentity = youtubeSessionIdentity(url).replace(/^@/, '')
  return {
    username: initial?.username || ytIdentity || 'youtube',
    displayName: initial?.displayName || ytIdentity || 'YouTube',
    avatarUrl: initial?.avatarUrl ?? null,
    url: initial?.url || url,
    platform: 'youtube',
    singleVideoUrl: initial?.singleVideoUrl ?? null
  }
}

interface PersistedSession {
  key: string
  platform: PlatformId
  url: string
  profile: ProfilePreview
  limit: number | null
  status: ProfileSession['status']
  postCount: number
  variants: MediaVariant[]
  warning: string | null
  error: string | null
  updatedAt: number
}

function loadPersistedSessions(): Record<string, ProfileSession> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return {}
    const out: Record<string, ProfileSession> = {}
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Partial<PersistedSession>
      if (
        typeof entry.key !== 'string' ||
        (entry.platform !== 'instagram' && entry.platform !== 'x' && entry.platform !== 'youtube') ||
        typeof entry.url !== 'string' ||
        !entry.profile ||
        !Array.isArray(entry.variants)
      ) {
        continue
      }
      const status: ProfileSession['status'] =
        entry.status === 'fetching' ? 'stopped' : entry.status ?? 'stopped'
      const variants = entry.variants.slice(0, MAX_PERSISTED_VARIANTS)
      out[entry.key] = {
        key: entry.key,
        platform: entry.platform,
        url: entry.url,
        profile: entry.profile,
        sessionId: null,
        limit: entry.limit === undefined ? DEFAULT_PROFILE_LIMIT : entry.limit,
        status,
        postCount: typeof entry.postCount === 'number' ? entry.postCount : variants.length,
        variants,
        selected: new Set(variants.map((_, i) => i)),
        warning: typeof entry.warning === 'string' ? entry.warning : null,
        error: typeof entry.error === 'string' ? entry.error : null,
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now()
      }
    }
    return out
  } catch {
    return {}
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null

function schedulePersist(sessions: Record<string, ProfileSession>): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    try {
      const list: PersistedSession[] = Object.values(sessions)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_PERSISTED_SESSIONS)
        .map((s) => ({
          key: s.key,
          platform: s.platform,
          url: s.url,
          profile: s.profile,
          limit: s.limit,
          status: s.status,
          postCount: s.postCount,
          variants: s.variants.slice(0, MAX_PERSISTED_VARIANTS),
          warning: s.warning,
          error: s.error,
          updatedAt: s.updatedAt
        }))
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list))
    } catch {
      // Ignore quota errors; in-memory cache still works.
    }
  }, 250)
}

const terminatedSessions = new Set<string>()
function markTerminated(sessionId: string): void {
  terminatedSessions.add(sessionId)
  buffered.delete(sessionId)
  if (terminatedSessions.size > 200) {
    const oldest = terminatedSessions.values().next().value
    if (oldest) terminatedSessions.delete(oldest)
  }
}

function ensureGlobalListener(): void {
  if (listenerInstalled) return
  listenerInstalled = true
  window.api.onProfileProgress((event) => {
    if (terminatedSessions.has(event.sessionId)) return
    const key = sessionToKey.get(event.sessionId)
    if (!key) {
      const list = buffered.get(event.sessionId) ?? []
      list.push(event)
      buffered.set(event.sessionId, list)
      if (buffered.size > 32) {
        const oldest = buffered.keys().next().value
        if (oldest) buffered.delete(oldest)
      }
      return
    }
    useProfileSessions.getState().applyProgress(event)
  })
}

export const useProfileSessions = create<ProfileStore>((set, get) => ({
  sessions: loadPersistedSessions(),

  ensureStarted(url, initialProfile) {
    ensureGlobalListener()
    const key = profileSessionKey(url)
    const existing = get().sessions[key]
    if (existing && (existing.status === 'fetching' || existing.status === 'done' || existing.status === 'stopped')) {
      if (initialProfile && !existing.profile.avatarUrl && initialProfile.avatarUrl) {
        set((state) => {
          const next = {
            ...state.sessions,
            [key]: { ...state.sessions[key], profile: { ...state.sessions[key].profile, ...initialProfile } }
          }
          schedulePersist(next)
          return { sessions: next }
        })
      }
      return
    }
    get().startFetch(url, existing?.limit ?? DEFAULT_PROFILE_LIMIT, initialProfile ?? existing?.profile)
  },

  startFetch(url, limit, initialProfile) {
    ensureGlobalListener()
    const key = profileSessionKey(url)
    const platform = profilePlatformForUrl(url) ?? initialProfile?.platform ?? 'instagram'
    const prev = get().sessions[key]
    if (prev?.sessionId) {
      sessionToKey.delete(prev.sessionId)
      markTerminated(prev.sessionId)
      void window.api.stopProfileStream(prev.sessionId)
    }

    const token = (requestTokens.get(key) ?? 0) + 1
    requestTokens.set(key, token)

    const profile = defaultProfile(url, initialProfile ?? prev?.profile)
    set((state) => {
      const next: Record<string, ProfileSession> = {
        ...state.sessions,
        [key]: {
          key,
          platform,
          url: profile.url,
          profile,
          sessionId: null,
          limit,
          status: 'fetching',
          postCount: 0,
          variants: [],
          selected: new Set(),
          warning: null,
          error: null,
          updatedAt: Date.now()
        }
      }
      schedulePersist(next)
      return { sessions: next }
    })

    void window.api
      .startProfileStream(url, limit)
      .then(({ sessionId, profile: resolvedProfile }) => {
        if (requestTokens.get(key) !== token) {
          markTerminated(sessionId)
          void window.api.stopProfileStream(sessionId)
          return
        }
        sessionToKey.set(sessionId, key)
        set((state) => {
          const cur = state.sessions[key]
          if (!cur) return state
          const next = {
            ...state.sessions,
            [key]: {
              ...cur,
              sessionId,
              profile: resolvedProfile,
              platform: resolvedProfile.platform ?? cur.platform,
              updatedAt: Date.now()
            }
          }
          schedulePersist(next)
          return { sessions: next }
        })
        const queued = buffered.get(sessionId)
        if (queued) {
          buffered.delete(sessionId)
          for (const ev of queued) get().applyProgress(ev)
        }
      })
      .catch((err: unknown) => {
        if (requestTokens.get(key) !== token) return
        set((state) => {
          const cur = state.sessions[key]
          if (!cur) return state
          const next = {
            ...state.sessions,
            [key]: {
              ...cur,
              status: 'error' as const,
              error: err instanceof Error ? err.message : String(err),
              updatedAt: Date.now()
            }
          }
          schedulePersist(next)
          return { sessions: next }
        })
      })
  },

  stopFetch(key) {
    const cur = get().sessions[key]
    if (!cur || cur.status !== 'fetching') return
    // Invalidate any pending startProfileStream promise even before sessionId arrives.
    requestTokens.set(key, (requestTokens.get(key) ?? 0) + 1)
    if (cur.sessionId) {
      const activeId = cur.sessionId
      sessionToKey.delete(activeId)
      markTerminated(activeId)
      void window.api.stopProfileStream(activeId)
    }
    set((state) => {
      const entry = state.sessions[key]
      if (!entry) return state
      const next = {
        ...state.sessions,
        [key]: { ...entry, sessionId: null, status: 'stopped' as const, updatedAt: Date.now() }
      }
      schedulePersist(next)
      return { sessions: next }
    })
  },

  removeSession(key) {
    const cur = get().sessions[key]
    if (cur?.sessionId) {
      sessionToKey.delete(cur.sessionId)
      markTerminated(cur.sessionId)
      void window.api.stopProfileStream(cur.sessionId)
    }
    requestTokens.delete(key)
    set((state) => {
      if (!(key in state.sessions)) return state
      const next = { ...state.sessions }
      delete next[key]
      schedulePersist(next)
      return { sessions: next }
    })
  },

  setSelected(key, nextSelected) {
    set((state) => {
      const cur = state.sessions[key]
      if (!cur) return state
      return {
        sessions: {
          ...state.sessions,
          [key]: { ...cur, selected: nextSelected }
        }
      }
    })
  },

  applyProgress(event) {
    const key = sessionToKey.get(event.sessionId)
    if (!key) return
    if (event.status !== 'fetching') {
      sessionToKey.delete(event.sessionId)
      markTerminated(event.sessionId)
    }
    set((state) => {
      const cur = state.sessions[key]
      if (!cur || cur.sessionId !== event.sessionId) return state
      const startIdx = cur.variants.length
      const nextVariants = event.added.length > 0 ? [...cur.variants, ...event.added] : cur.variants
      let nextSelected = cur.selected
      if (event.added.length > 0) {
        nextSelected = new Set(cur.selected)
        for (let i = startIdx; i < nextVariants.length; i++) nextSelected.add(i)
      }
      const next = {
        ...state.sessions,
        [key]: {
          ...cur,
          sessionId: event.status === 'fetching' ? cur.sessionId : null,
          profile: event.profile ?? cur.profile,
          postCount: event.postCount,
          variants: nextVariants,
          selected: nextSelected,
          warning: event.warning ?? cur.warning,
          error: event.error ?? cur.error,
          status: event.status,
          updatedAt: Date.now()
        }
      }
      if (event.status !== 'fetching') {
        schedulePersist(next)
      }
      return { sessions: next }
    })
  }
}))
