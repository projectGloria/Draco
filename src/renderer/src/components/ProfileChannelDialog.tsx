import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardItem, MediaVariant, NewDownload, PlaylistEntryInfo } from '@shared/types'
import { useT } from '../i18n'
import { formatEta } from '../lib/format'
import { useThumbnail } from '../lib/icons'
import { useApp } from '../store/app'
import {
  DEFAULT_PROFILE_LIMIT,
  profilePlatformForUrl,
  profileSessionKey,
  useProfileSessions
} from '../store/profiles'
import { reportError, toast } from '../store/toasts'
import Dialog, { GhostButton, PrimaryButton } from './Dialog'
import FileIcon from './FileIcon'
import { CheckIcon, FolderIcon, InstagramIcon, PlayIcon, XIcon, YouTubeIcon } from './Icons'

const ITEM_LIMITS: Array<{ label: string; value: number | null }> = [
  { label: '25', value: 25 },
  { label: '50', value: 50 },
  { label: '100', value: 100 },
  { label: '250', value: 250 },
  { label: '500', value: 500 },
  { label: 'All', value: null }
]

const YOUTUBE_QUALITIES: Array<{ label: string; height: number | null }> = [
  { label: 'BEST', height: null },
  { label: '1080p', height: 1080 },
  { label: '720p', height: 720 },
  { label: '480p', height: 480 },
  { label: '360p', height: 360 }
]

const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'm4v'])
const AUDIO_EXTS = new Set(['m4a', 'mp3', 'aac', 'ogg', 'opus', 'wav'])

export default function ProfileChannelDialog({
  url,
  clipboardItem,
  onClose,
  onAdded,
  onSingleVideo
}: {
  url: string
  clipboardItem?: ClipboardItem
  onClose(): void
  onAdded?(): void
  onSingleVideo?(singleUrl: string): void
}): React.ReactElement {
  const t = useT()
  const categories = useApp((s) => s.categories)
  const queues = useApp((s) => s.queues)
  const key = profileSessionKey(url)

  const session = useProfileSessions((s) => s.sessions[key])
  const ensureStarted = useProfileSessions((s) => s.ensureStarted)
  const startFetch = useProfileSessions((s) => s.startFetch)
  const stopFetch = useProfileSessions((s) => s.stopFetch)
  const setSelected = useProfileSessions((s) => s.setSelected)

  const [query, setQuery] = useState('')
  const [dir, setDir] = useState<string | null>(null)
  const [categoryId, setCategoryId] = useState('')
  const [queueId, setQueueId] = useState('')
  const [description, setDescription] = useState('')
  const [ytHeight, setYtHeight] = useState<number | null>(1080)
  const [ytAudioOnly, setYtAudioOnly] = useState(false)
  const [adding, setAdding] = useState(false)
  const submission = useRef(false)

  useEffect(() => {
    ensureStarted(url, clipboardItem?.instagramProfile)
  }, [ensureStarted, url, clipboardItem?.instagramProfile])

  const platform = session?.platform ?? profilePlatformForUrl(url) ?? 'instagram'
  const isYouTube = platform === 'youtube'
  const folderPrefix = platform === 'instagram' ? 'Instagram' : platform === 'x' ? 'Twitter' : 'YouTube'

  const profile = session?.profile ?? clipboardItem?.instagramProfile ?? {
    username: platform,
    displayName: platform,
    avatarUrl: null,
    url,
    platform
  }
  const limit = session?.limit !== undefined ? session.limit : DEFAULT_PROFILE_LIMIT
  const status = session?.status ?? 'fetching'
  const postCount = session?.postCount ?? 0
  const variants = session?.variants ?? []
  const selected = session?.selected ?? EMPTY_SET
  const warning = session?.warning ?? null
  const error = session?.error ?? null
  const avatar = useThumbnail(profile.avatarUrl)

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return variants
      .map((variant, index) => ({ variant, index }))
      .filter(({ variant }) => {
        if (!needle) return true
        return `${variant.label} ${variant.filename ?? ''} ${variant.container ?? ''}`
          .toLowerCase()
          .includes(needle)
      })
  }, [variants, query])

  const filtered = visible.length !== variants.length

  async function browse(): Promise<void> {
    const chosen = await window.api.chooseDirectory(dir ?? undefined)
    if (chosen) setDir(chosen)
  }

  async function start(autoStart: boolean): Promise<void> {
    if (submission.current || adding || selected.size === 0) return
    submission.current = true
    setAdding(true)
    try {
      const chosenVariants = variants
        .map((variant, index) => ({ variant, index }))
        .filter(({ index }) => selected.has(index))
        .map(({ variant }) => variant)

      if (isYouTube) {
        const entries: PlaylistEntryInfo[] = chosenVariants.map((variant) => ({
          url: variant.url,
          title: variant.label || variant.filename || 'Video',
          duration: variant.duration ?? null,
          thumbnailUrl: variant.thumbnailUrl ?? null
        }))
        const title = profile.displayName || profile.username || 'YouTube'
        const { accepted } = await window.api.addPlaylist({
          entries,
          title,
          height: ytAudioOnly ? null : ytHeight,
          audioOnly: ytAudioOnly,
          queueId: queueId || null,
          dir: dir ?? undefined
        })
        toast('info', t('resolvingFrom', { count: accepted, title }))
        onAdded?.()
        onClose()
        return
      }

      const folder = `${folderPrefix}/${profile.username}`
      const groupId = window.crypto.randomUUID()
      const inputs: NewDownload[] = chosenVariants.map((variant) => ({
        url: variant.url,
        sourceUrl: profile.url,
        thumbnailUrl: profile.avatarUrl ?? variant.thumbnailUrl ?? undefined,
        groupId,
        groupName: profile.username,
        groupFolder: folder,
        filename: variant.filename ?? variant.label,
        dir: dir ?? undefined,
        categoryId: categoryId || null,
        queueId: queueId || null,
        headers: { referer: profile.url },
        description: description.trim(),
        autoStart,
        suppressProgressWindow: clipboardItem !== undefined
      }))
      await window.api.addDownloads(inputs)
      onAdded?.()
      onClose()
    } catch (err) {
      reportError(isYouTube ? t('playlistAddFailed') : t('addFailed'), err)
    } finally {
      submission.current = false
      setAdding(false)
    }
  }

  const handleToggleCard = useCallback((index: number) => {
    const cur = useProfileSessions.getState().sessions[key]?.selected ?? EMPTY_SET
    const next = new Set(cur)
    if (next.has(index)) next.delete(index)
    else next.add(index)
    setSelected(key, next)
  }, [key, setSelected])

  const progressPct =
    limit && limit > 0 ? Math.min(100, Math.round((postCount / limit) * 100)) : null

  const PlatformIcon =
    platform === 'youtube' ? YouTubeIcon : platform === 'x' ? XIcon : InstagramIcon

  return (
    <Dialog
      title={profile.displayName || profile.username}
      subtitle={`@${profile.username} · ${profile.url}`}
      width={780}
      onClose={onClose}
      footer={
        <>
          {isYouTube && profile.singleVideoUrl && onSingleVideo && (
            <GhostButton
              onClick={() => {
                onSingleVideo(profile.singleVideoUrl!)
                onClose()
              }}
            >
              {t('justThisVideo')}
            </GhostButton>
          )}
          <span className="flex-1" />
          <GhostButton onClick={onClose}>{t('cancel')}</GhostButton>
          {!isYouTube && (
            <GhostButton
              onClick={() => void start(false)}
              disabled={adding || selected.size === 0}
            >
              {selected.size > 0 ? t('addLaterCount', { count: selected.size }) : t('downloadLater')}
            </GhostButton>
          )}
          <PrimaryButton
            onClick={() => void start(true)}
            disabled={adding || selected.size === 0}
          >
            {isYouTube
              ? selected.size > 0
                ? t('addVideosCount', { count: selected.size })
                : t('add')
              : selected.size > 0
                ? t('startCount', { count: selected.size })
                : t('startDownload')}
          </PrimaryButton>
        </>
      }
    >
      <div className="space-y-3.5">
        {/* Profile / Channel header & item limiter */}
        <div className="rounded-xl border border-line bg-white/[0.025] px-3.5 py-3 flex items-center gap-3.5">
          <div className="w-12 h-12 rounded-full bg-black/30 border border-line overflow-hidden grid place-items-center shrink-0 text-muted">
            {avatar ? (
              <img src={avatar} alt="" draggable={false} className="w-full h-full object-cover" />
            ) : (
              <PlatformIcon className="w-6 h-6" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold truncate">{profile.displayName}</div>
            <div className="text-[11px] text-faint truncate flex items-center gap-1.5">
              <PlatformIcon className="w-3 h-3 shrink-0" />
              <span className="truncate">@{profile.username}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <label className="text-[10.5px] uppercase tracking-[0.4px] text-faint">
              {t('postLimit')}
            </label>
            <select
              value={limit === null ? 'all' : String(limit)}
              onChange={(event) => {
                const raw = event.target.value
                const next = raw === 'all' ? null : Number(raw)
                startFetch(url, next, profile)
              }}
              className="field !w-auto !py-1 !px-2.5 text-[11.5px]"
            >
              {ITEM_LIMITS.map((opt) => (
                <option key={opt.label} value={opt.value === null ? 'all' : String(opt.value)}>
                  {opt.value === null ? t('unlimited') : opt.label}
                </option>
              ))}
            </select>
            {status === 'fetching' ? (
              <button
                type="button"
                className="h-7 px-2.5 rounded-lg border border-line text-[11px] text-muted hover:text-ink hover:bg-white/[0.06] transition-colors"
                onClick={() => stopFetch(key)}
              >
                {t('stopFetching')}
              </button>
            ) : (
              <button
                type="button"
                className="h-7 px-2.5 rounded-lg border border-line text-[11px] text-muted hover:text-ink hover:bg-white/[0.06] transition-colors"
                onClick={() => startFetch(url, limit, profile)}
              >
                {t('refetchPosts')}
              </button>
            )}
          </div>
        </div>

        {/* Live counter & progress bar */}
        <div className="rounded-lg border border-line bg-white/[0.02] px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <span className="font-medium tnum">
              {status === 'fetching'
                ? limit
                  ? t('fetchingPostsLimit', { posts: postCount, limit, files: variants.length })
                  : t('fetchingPostsUnlimited', { posts: postCount, files: variants.length })
                : status === 'stopped'
                  ? t('stoppedPostsSummary', { posts: postCount, files: variants.length })
                  : t('fetchedPostsSummary', { posts: postCount, files: variants.length })}
            </span>
            {status === 'fetching' && progressPct !== null && (
              <span className="text-[11px] text-faint tnum">{progressPct}%</span>
            )}
          </div>
          {status === 'fetching' && (
            <div className="h-1.5 mt-2 rounded-full bg-white/[0.06] overflow-hidden">
              {progressPct !== null ? (
                <span
                  className="block h-full rounded-full transition-[width] duration-150"
                  style={{ width: `${Math.max(4, progressPct)}%`, background: 'var(--grad)' }}
                />
              ) : (
                <span
                  className="loading-sweep block h-full w-1/3 rounded-full"
                  style={{ background: 'var(--grad)' }}
                />
              )}
            </div>
          )}
        </div>

        {warning && (
          <div
            role="status"
            className="rounded-lg px-3 py-2 text-[11.5px] leading-relaxed border border-[rgba(251,191,36,0.25)] bg-[rgba(251,191,36,0.08)] text-warn"
          >
            {warning}
          </div>
        )}

        {error && (
          <div className="rounded-lg px-3 py-2.5 text-[11.5px] leading-relaxed border border-[rgba(251,191,36,0.25)] bg-[rgba(251,191,36,0.08)] text-warn">
            {t('noMediaFound', { error })}
          </div>
        )}

        {/* Visual media grid */}
        {variants.length > 0 && (
          <section className="border border-line rounded-lg bg-white/[0.02] overflow-hidden">
            <div className="px-3.5 py-2 bg-white/[0.04] border-b border-line flex items-center gap-3">
              <div className="min-w-0 flex-1 text-[11px] text-faint tnum">
                {t('selectedOfSize', { selected: selected.size, total: variants.length })}
              </div>
              <div className="flex items-center gap-2 text-[10px] uppercase tracking-[0.3px]">
                <button
                  type="button"
                  className="text-faint hover:text-ink transition-colors"
                  onClick={() =>
                    setSelected(key, new Set([...selected, ...visible.map(({ index }) => index)]))
                  }
                >
                  {filtered ? t('selectMatches') : t('selectAll')}
                </button>
                <button
                  type="button"
                  className="text-faint hover:text-ink transition-colors"
                  onClick={() => {
                    const next = new Set(selected)
                    for (const { index } of visible) next.delete(index)
                    setSelected(key, next)
                  }}
                >
                  {filtered ? t('clearMatches') : t('selectNone')}
                </button>
              </div>
            </div>

            <div className="px-3 py-2 border-b border-line bg-black/10">
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('searchFetchedPlaceholder')}
                className="field !py-1.5 text-[11.5px]"
                spellCheck={false}
              />
            </div>

            <div className="max-h-[320px] overflow-y-auto p-2.5">
              {visible.length === 0 ? (
                <div className="py-8 text-center text-[11.5px] text-faint">
                  {t('noFetchedMatch', { query })}
                </div>
              ) : (
                <div
                  className={
                    isYouTube
                      ? 'grid grid-cols-3 max-[620px]:grid-cols-2 gap-2.5'
                      : 'grid grid-cols-4 max-[620px]:grid-cols-3 gap-2.5'
                  }
                >
                  {visible.map(({ variant, index }) => (
                    <MediaGridCard
                      key={`${variant.url}-${index}`}
                      index={index}
                      variant={variant}
                      isYouTube={isYouTube}
                      checked={selected.has(index)}
                      onToggle={handleToggleCard}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {/* YouTube quality & format options */}
        {isYouTube ? (
          <div className="grid grid-cols-3 max-[560px]:grid-cols-1 gap-3">
            <div>
              <label className="label">{t('quality')}</label>
              <select
                value={ytHeight === null ? 'best' : String(ytHeight)}
                onChange={(event) =>
                  setYtHeight(event.target.value === 'best' ? null : Number(event.target.value))
                }
                disabled={ytAudioOnly}
                className="field text-[12.5px]"
              >
                {YOUTUBE_QUALITIES.map((q) => (
                  <option key={q.label} value={q.height === null ? 'best' : String(q.height)}>
                    {q.label === 'BEST' ? t('bestAvailable') : q.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">{t('format')}</label>
              <select
                value={ytAudioOnly ? 'audio' : 'video'}
                onChange={(event) => setYtAudioOnly(event.target.value === 'audio')}
                className="field text-[12.5px]"
              >
                <option value="video">{t('video')}</option>
                <option value="audio">{t('audioOnly')}</option>
              </select>
            </div>
            <div>
              <label className="label">{t('queue')}</label>
              <select
                value={queueId}
                onChange={(event) => setQueueId(event.target.value)}
                className="field text-[12.5px]"
              >
                <option value="">{t('startRightAway')}</option>
                {queues.map((queue) => (
                  <option key={queue.id} value={queue.id}>
                    {queue.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ) : (
          <>
            {/* Destination & options for Instagram / Twitter */}
            <div>
              <label className="label">{t('saveTo')}</label>
              <button
                type="button"
                onClick={() => void browse()}
                className="field text-left text-[12.5px] flex items-center gap-2 hover:bg-white/[0.06] transition-colors"
              >
                <FolderIcon className="w-4 h-4 text-faint shrink-0" />
                <span className={'truncate ' + (dir ? '' : 'text-faint')}>
                  {dir ?? t('automaticCategory')}
                </span>
              </button>
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-faint">
                <span>{t('profileSubfolderNote', { folder: `${folderPrefix}\\${profile.username}` })}</span>
                {dir && (
                  <button
                    type="button"
                    onClick={() => setDir(null)}
                    className="hover:text-ink transition-colors"
                  >
                    {t('useCategoryFolder')}
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 max-[560px]:grid-cols-1 gap-3">
              <div>
                <label className="label">{t('category')}</label>
                <select
                  value={categoryId}
                  onChange={(event) => setCategoryId(event.target.value)}
                  className="field text-[12.5px]"
                >
                  <option value="">{t('automaticByExtension')}</option>
                  {categories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="label">{t('queue')}</label>
                <select
                  value={queueId}
                  onChange={(event) => setQueueId(event.target.value)}
                  className="field text-[12.5px]"
                >
                  <option value="">{t('none')}</option>
                  {queues.map((queue) => (
                    <option key={queue.id} value={queue.id}>
                      {queue.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="label">{t('description')}</label>
              <input
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                className="field text-[12.5px]"
              />
            </div>
          </>
        )}
      </div>
    </Dialog>
  )
}

const EMPTY_SET = new Set<number>()

const visibilityCallbacks = new WeakMap<Element, () => void>()
let sharedCardObserver: IntersectionObserver | null = null
function observeCard(el: Element, onVisible: () => void): () => void {
  if (!sharedCardObserver) {
    sharedCardObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const cb = visibilityCallbacks.get(entry.target)
          if (cb) {
            visibilityCallbacks.delete(entry.target)
            sharedCardObserver?.unobserve(entry.target)
            cb()
          }
        }
      },
      { rootMargin: '180px' }
    )
  }
  visibilityCallbacks.set(el, onVisible)
  sharedCardObserver.observe(el)
  return () => {
    visibilityCallbacks.delete(el)
    sharedCardObserver?.unobserve(el)
  }
}

const MediaGridCard = memo(function MediaGridCard({
  index,
  variant,
  isYouTube,
  checked,
  onToggle
}: {
  index: number
  variant: MediaVariant
  isYouTube: boolean
  checked: boolean
  onToggle(index: number): void
}): React.ReactElement {
  const cardRef = useRef<HTMLButtonElement | null>(null)
  const [inView, setInView] = useState(false)

  useEffect(() => {
    const el = cardRef.current
    if (!el || inView) return
    return observeCard(el, () => setInView(true))
  }, [inView])

  const ext = (variant.container ?? '').toLowerCase()
  const isVideo = isYouTube || VIDEO_EXTS.has(ext)
  const isAudio = AUDIO_EXTS.has(ext)
  const name = variant.filename ?? variant.label
  const thumbSource = inView
    ? (variant.thumbnailUrl ?? (!isVideo && !isAudio ? variant.url : null))
    : null
  const thumb = useThumbnail(thumbSource)
  const durationLabel =
    isYouTube && typeof variant.duration === 'number' && variant.duration > 0
      ? formatEta(variant.duration)
      : null

  return (
    <button
      ref={cardRef}
      type="button"
      onClick={() => onToggle(index)}
      title={name}
      className={
        `group relative ${isYouTube ? 'aspect-video' : 'aspect-square'} rounded-lg overflow-hidden border text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ` +
        (checked
          ? 'border-[var(--accent)] ring-1 ring-[var(--accent)] bg-black/40'
          : 'border-line bg-black/25 opacity-60 hover:opacity-90')
      }
    >
      {thumb ? (
        <img
          src={thumb}
          alt=""
          draggable={false}
          className="w-full h-full object-cover transition-transform duration-150 group-hover:scale-[1.03]"
        />
      ) : (
        <div className="w-full h-full grid place-items-center bg-white/[0.03]">
          {isYouTube ? (
            <PlayIcon className="w-6 h-6 text-faint opacity-70" />
          ) : (
            <FileIcon name={name} className="w-7 h-7 opacity-70" />
          )}
        </div>
      )}

      {/* Selection checkbox badge */}
      <span
        className={
          'absolute top-1.5 left-1.5 w-5 h-5 rounded-md grid place-items-center border transition-colors ' +
          (checked
            ? 'bg-[var(--accent)] border-[var(--accent)] text-white shadow'
            : 'bg-black/55 border-white/35 text-transparent')
        }
      >
        <CheckIcon className="w-3 h-3" />
      </span>

      {/* Media type or duration badge */}
      <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/70 text-[9.5px] font-semibold uppercase tracking-[0.3px] text-white/90 flex items-center gap-1 tnum">
        {isVideo && <PlayIcon className="w-2.5 h-2.5" />}
        {durationLabel ?? (ext || 'FILE')}
      </span>

      {/* Bottom filename / title scrim */}
      <div className="absolute inset-x-0 bottom-0 px-2 py-1 bg-gradient-to-t from-black/85 via-black/50 to-transparent">
        <div className="text-[10px] text-white/95 truncate">{name}</div>
      </div>
    </button>
  )
})
