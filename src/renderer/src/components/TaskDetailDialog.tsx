import { useEffect, useRef, useState } from 'react'
import type { DownloadTask, Segment, TaskLiveDetail } from '@shared/types'
import { displayTaskUrl } from '@shared/display-source'
import { shortYouTubeUrl, youtubeThumbnailUrl } from '@shared/youtube-link'
import { formatBytes, formatEta, formatSpeed, formatWhen, percent } from '../lib/format'
import { isPlayableMediaExtension, isPlayableMediaTask } from '@shared/playable-media'
import { useT } from '../i18n'
import { useThumbnail } from '../lib/icons'
import { HISTORY_SAMPLES, speedHistory } from '../lib/history'
import { recoveryHint } from '@shared/recovery'
import { categoryName, useApp } from '../store/app'
import { reportError, toast } from '../store/toasts'
import Dialog, { GhostButton } from './Dialog'
import ContextMenu, { type MenuPosition } from './ContextMenu'
import FileIcon from './FileIcon'
import ProgressBar, { barColor } from './ProgressBar'
import { InfoIcon, LinkIcon, ListIcon, TrackerIcon, UsersIcon } from './Icons'

type TorrentTab = 'general' | 'trackers' | 'peers' | 'sources' | 'content'

/**
 * IDM's signature screen: what every connection is doing right now.
 *
 * The segment list is the whole reason for the custom engine, so it gets shown
 * honestly - one bar per segment over its own byte range, live, including the
 * ones that were split off mid-flight from a connection that was falling behind.
 */

/**
 * Per-connection and per-peer diagnostics, polled while this dialog is open.
 *
 * They are deliberately not on the progress feed - see `TaskProgress` - so this
 * is the one place that pays for them. Once a second is faster than anyone can
 * read a peer table and slow enough that a large torrent's panel costs nothing
 * noticeable; the poll is also what keeps the task marked as watched in main,
 * which is what makes the runner rebuild the panel at all.
 */
const DETAIL_POLL_MS = 1000

/**
 * Polls for as long as the dialog is open, whatever the task's status.
 *
 * Deliberately not gated on the download still running: a finished torrent that
 * is seeding is `done` and has the liveliest peer table in the app, and it is
 * one round trip a second for one task either way.
 */
function useLiveDetail(id: string): TaskLiveDetail | null {
  const [detail, setDetail] = useState<TaskLiveDetail | null>(null)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const poll = async (): Promise<void> => {
      try {
        const next = await window.api.taskDetail(id)
        if (!cancelled) setDetail(next)
      } catch {
        // A task that went away mid-poll is not worth a message; the dialog
        // closes itself when the row leaves the list.
      }
      // Rescheduled after the answer rather than on an interval, so a slow
      // round trip cannot stack requests on top of each other.
      if (!cancelled) timer = setTimeout(() => void poll(), DETAIL_POLL_MS)
    }

    void poll()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [id])

  return detail
}

export default function TaskDetailDialog({
  id,
  onClose
}: {
  id: string
  onClose(): void
}): React.ReactElement | null {
  const storedTask = useApp((s) => s.tasks.find((t) => t.id === id))
  const categories = useApp((s) => s.categories)
  const queues = useApp((s) => s.queues)

  const [filename, setFilename] = useState(storedTask?.filename ?? '')
  const [description, setDescription] = useState(storedTask?.description ?? '')
  const [queueId, setQueueId] = useState(storedTask?.queueId ?? '')
  const previousTask = useRef(storedTask)
  const t = useT()
  const [torrentTab, setTorrentTab] = useState<TorrentTab>('content')

  const detail = useLiveDetail(id)

  useEffect(() => {
    if (!storedTask) { onClose(); return }
    const previous = previousTask.current
    // A probe can settle the name after this dialog opened. Follow server
    // changes for untouched fields without discarding the user's own edits.
    setFilename((current) => current === (previous?.filename ?? '') ? storedTask.filename : current)
    setDescription((current) => current === (previous?.description ?? '') ? storedTask.description : current)
    setQueueId((current) => current === (previous?.queueId ?? '') ? storedTask.queueId ?? '' : current)
    previousTask.current = storedTask
  }, [storedTask, onClose])

  const storedCanonicalUrl = storedTask
    ? (storedTask.youtube?.pageUrl ?? storedTask.sourceUrl ?? storedTask.url)
    : null
  const thumbnail = useThumbnail(
    storedTask ? (storedTask.thumbnailUrl ?? youtubeThumbnailUrl(storedCanonicalUrl!)) : null
  )

  if (!storedTask) return null

  // The list feed carries everything except the diagnostics; the poll carries
  // only those. Merged here so the rest of this component reads one object.
  const task: DownloadTask = detail
    ? { ...storedTask, segments: detail.segments, torrentInfo: detail.torrentInfo }
    : storedTask

  const running = task.status === 'downloading' || task.status === 'probing' || task.status === 'queued' ||
    task.status === 'processing' || task.status === 'scanning'
  const hint = recoveryHint(task)
  const showContents = task.kind === 'torrent' && torrentTab === 'content'
  const canonicalUrl = storedCanonicalUrl!
  const shownUrl = displayTaskUrl(task)
  const copyAddress = shortYouTubeUrl(canonicalUrl) ?? canonicalUrl

  async function patchTask(patch: { filename?: string; description?: string; queueId?: string | null }): Promise<void> {
    try {
      await window.api.updateTask(id, patch)
    } catch (err) {
      reportError(t('saveFailed'), err)
    }
  }

  return (
    <Dialog
      title={task.filename}
      subtitle={shownUrl}
      width={task.kind === 'torrent' ? 1080 : 740}
      height={task.kind === 'torrent' ? 600 : undefined}
      onClose={onClose}
      footer={
        <>
          <GhostButton
            onClick={() => {
              void window.api.copyToClipboard(copyAddress)
              toast('info', t('urlCopied'))
            }}
          >
            {t('copyUrl')}
          </GhostButton>
          <GhostButton onClick={() => void window.api.revealFile(id)}>{t('openFolder')}</GhostButton>
          {task.kind !== 'torrent' && isPlayableMediaTask(task) && (
            <GhostButton
              onClick={() => {
                void window.api.watchExternal(id)
                  .then((ok) => { if (!ok) toast('info', t('watchExternalFailed')) })
                  .catch((error) => reportError(t('watchExternalFailed'), error))
              }}
              disabled={task.received <= 0 && task.status !== 'downloading' && task.status !== 'done'}
            >
              {t('watchOpenExternal')}
            </GhostButton>
          )}
          <GhostButton
            onClick={() => {
              const call = running
                ? window.api.pauseTasks([id])
                : task.status === 'missing' || task.status === 'done'
                  ? window.api.redownload(id)
                  : window.api.startTasks([id])
              void call.catch((err) => reportError(t('commandFailed'), err))
            }}
          >
            {running ? t('stop') : task.status === 'missing' || task.status === 'done' ? t('redownload') : task.status === 'error' ? t('retry') : t('resume')}
          </GhostButton>
        </>
      }
    >
      <div className={showContents ? 'flex h-full flex-col' : undefined}>
        <Overview
          task={task}
          shownUrl={shownUrl}
          thumbnail={thumbnail}
          categoryLabel={showContents ? undefined : categoryName(categories, task.categoryId)}
        />
        {task.kind === 'torrent' ? (
          <TorrentDetails task={task} tab={torrentTab} onTabChange={setTorrentTab} />
        ) : (
          <>
            <div className="mt-5">
              <SectionLabel>
                {t('connections')}
                <span className="text-faint font-normal normal-case tracking-normal ml-2">
                  {t('activeOf', { active: task.segments.filter((s) => s.active).length, total: task.segments.length })}
                  {' · '}
                  {task.resumable ? t('resumeSupported') : t('resumeNotSupported')}
                </span>
              </SectionLabel>

              {/* A playlist's pieces have no offset in the finished file until they
                  are joined, so there is no map to draw for one. */}
              {task.kind === 'file' && task.size ? (
                <FileMap segments={task.segments} size={task.size} />
              ) : null}

              <div className="mt-3 space-y-1.5 max-h-[220px] overflow-y-auto pr-1">
                {task.segments.length === 0 ? (
                  <p className="text-[12px] text-faint py-3">
                    {task.status === 'done'
                      ? t('downloadComplete')
                      : 'No connections yet — the download has not been started.'}
                  </p>
                ) : (
                  task.segments.map((segment, index) => (
                    <SegmentRow
                      key={index}
                      index={index}
                      segment={segment}
                      status={task.status}
                    />
                  ))
                )}
              </div>
            </div>

            <div className="mt-5">
              <SectionLabel>Speed, last 60 seconds</SectionLabel>
              <Sparkline id={id} live={task.status === 'downloading'} />
            </div>
          </>
        )}

        {!showContents && (
          <div className="mt-5 grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label className="label">{t('fileName')}</label>
              <input
                value={filename}
                disabled={task.kind === 'torrent'}
                onChange={(event) => setFilename(event.target.value)}
                onBlur={() => {
                  const trimmed = filename.trim()
                  if (task.kind !== 'torrent' && trimmed && trimmed !== task.filename) {
                    void patchTask({ filename: trimmed })
                  }
                }}
                spellCheck={false}
                className="field text-[12.5px]"
              />
              {task.kind === 'torrent' && <p className="mt-1.5 text-[11px] text-faint">{t('torrentNameFixed')}</p>}
            </div>
            <div>
              <label className="label">{t('queue')}</label>
              <select
                value={queueId}
                onChange={(event) => {
                  const next = event.target.value
                  setQueueId(next)
                  void patchTask({ queueId: next || null })
                }}
                className="field text-[12.5px]"
              >
                <option value="">None</option>
                {queues.map((queue) => (
                  <option key={queue.id} value={queue.id}>
                    {queue.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">{t('description')}</label>
              <input
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                onBlur={() => {
                  if (description !== task.description) {
                    void patchTask({ description })
                  }
                }}
                placeholder={t('optional')}
                className="field text-[12.5px]"
              />
            </div>
          </div>
        )}
      </div>

      {hint && !showContents && (
        <div role="alert" className="mt-4 rounded-lg px-3 py-2.5 text-[11.5px] leading-relaxed border border-[rgba(248,113,113,0.25)] bg-[rgba(248,113,113,0.08)]">
          <div className="font-semibold text-err">{t('nextStep')}</div>
          <div className="mt-1">{t(hint)}</div>
          {task.error && <div className="mt-2 text-faint break-words">{task.error}</div>}
        </div>
      )}
    </Dialog>
  )
}

function TorrentDetails({
  task,
  tab,
  onTabChange
}: {
  task: DownloadTask
  tab: TorrentTab
  onTabChange(tab: TorrentTab): void
}): React.ReactElement {
  const t = useT()
  const info = task.torrentInfo
  const files = info?.files ?? task.torrentFiles
  const tabs: Array<{ id: TorrentTab; label: string; icon: React.ReactElement }> = [
    {
      id: 'content',
      label: `${t('tabContent')}${files ? ` (${files.length})` : ''}`,
      icon: <ListIcon className="w-3.5 h-3.5" />
    },
    { id: 'general', label: t('tabGeneral'), icon: <InfoIcon className="w-3.5 h-3.5" /> },
    {
      id: 'trackers',
      label: `${t('trackers')}${info ? ` (${info.trackers.length})` : ''}`,
      icon: <TrackerIcon className="w-3.5 h-3.5" />
    },
    {
      id: 'peers',
      label: `${t('peers')}${info ? ` (${info.peers.length})` : ''}`,
      icon: <UsersIcon className="w-3.5 h-3.5" />
    },
    {
      id: 'sources',
      label: `${t('tabSources')}${info ? ` (${info.sources.length})` : ''}`,
      icon: <LinkIcon className="w-3.5 h-3.5" />
    }
  ]

  return (
    <div className={'mt-4 border border-line rounded-lg overflow-hidden bg-white/[0.02] ' +
      (tab === 'content' ? 'flex min-h-0 flex-1 flex-col' : '')}>
      <div className="flex shrink-0 items-center border-b border-line bg-white/[0.03] overflow-x-auto">
        {tabs.map((entry) => (
          <button
            key={entry.id}
            type="button"
            aria-pressed={tab === entry.id}
            onClick={() => onTabChange(entry.id)}
            className={
              'flex items-center gap-1.5 px-3.5 py-2.5 text-[11px] font-semibold whitespace-nowrap border-r border-line transition-colors ' +
              (tab === entry.id ? 'text-ink bg-white/[0.07]' : 'text-faint hover:text-ink hover:bg-white/[0.04]')
            }
            style={tab === entry.id ? { boxShadow: 'inset 0 -2px 0 var(--accent)' } : undefined}
          >
            <span className="shrink-0" style={tab === entry.id ? { color: 'var(--accent)' } : undefined}>
              {entry.icon}
            </span>
            {entry.label}
          </button>
        ))}
      </div>

      <div className={tab === 'content' ? 'min-h-0 flex-1 overflow-auto' : 'min-h-[245px] max-h-[330px] overflow-auto p-3'}>
        {tab === 'content' && files?.length ? (
          <TorrentContent task={task} />
        ) : !info || tab === 'content' ? (
          <div className="h-full min-h-[160px] grid place-items-center px-3 text-center text-[12px] text-faint">
            {t('torrentDetailsPending')}
          </div>
        ) : tab === 'general' ? (
          <TorrentGeneral task={task} />
        ) : tab === 'trackers' ? (
          <SimpleTorrentList
            heading="Tracker URL"
            rows={info.trackers}
            empty="This torrent has no tracker URLs and is using peer discovery."
          />
        ) : tab === 'sources' ? (
          <SimpleTorrentList
            heading="HTTP source"
            rows={info.sources}
            empty="This torrent does not advertise HTTP web seeds."
          />
        ) : (
          <TorrentPeers task={task} />
        )}
      </div>
    </div>
  )
}

function TorrentGeneral({ task }: { task: DownloadTask }): React.ReactElement {
  const t = useT()
  const info = task.torrentInfo!
  return (
    <div className="grid grid-cols-3 gap-x-5 gap-y-4 text-[11.5px]">
      <Fact label={t('infoHash')} value={info.infoHash} wide />
      <Fact label={t('selectedSize')} value={formatBytes(task.size)} />
      <Fact label={t('downloaded')} value={formatBytes(task.received)} />
      <Fact label={t('uploaded')} value={formatBytes(info.uploaded)} />
      <Fact label={t('shareRatio')} value={info.ratio.toFixed(2)} />
      <Fact label={t('connectedPeers')} value={String(info.peers.length)} />
      <Fact label={t('trackers')} value={String(info.trackers.length)} />
      <Fact label={t('httpSources')} value={String(info.sources.length)} />
    </div>
  )
}

function SimpleTorrentList({
  heading,
  rows,
  empty
}: {
  heading: string
  rows: string[]
  empty: string
}): React.ReactElement {
  if (rows.length === 0) return <div className="py-16 text-center text-[12px] text-faint">{empty}</div>
  return (
    <div className="text-[11.5px]">
      <div className="grid grid-cols-[minmax(0,1fr)_90px] px-2 pb-2 text-[10px] uppercase tracking-[0.4px] text-faint">
        <span>{heading}</span><span>Status</span>
      </div>
      {rows.map((row) => (
        <div key={row} className="grid grid-cols-[minmax(0,1fr)_90px] px-2 py-2 border-t border-line">
          <span className="truncate" title={row}>{row}</span>
          <span style={{ color: 'var(--color-ok)' }}>Active</span>
        </div>
      ))}
    </div>
  )
}

function TorrentPeers({ task }: { task: DownloadTask }): React.ReactElement {
  const peers = task.torrentInfo!.peers
  if (peers.length === 0) {
    return <div className="py-16 text-center text-[12px] text-faint">No peers are connected right now.</div>
  }
  return (
    <div className="text-[11px]">
      <div className="grid grid-cols-[160px_minmax(0,1fr)_90px_90px] px-2 pb-2 text-[10px] uppercase tracking-[0.4px] text-faint">
        <span>Address</span><span>Client / type</span><span className="text-right">Down</span><span className="text-right">Up</span>
      </div>
      {peers.map((peer, index) => (
        <div key={`${peer.address}-${index}`} className="grid grid-cols-[160px_minmax(0,1fr)_90px_90px] px-2 py-2 border-t border-line tnum">
          <span className="truncate" title={peer.address}>{peer.address}</span>
          <span className="truncate text-muted" title={peer.client}>{peer.client || peer.type}</span>
          <span className="text-right">{formatSpeed(peer.downloadSpeed) || '—'}</span>
          <span className="text-right">{formatSpeed(peer.uploadSpeed) || '—'}</span>
        </div>
      ))}
    </div>
  )
}

function TorrentContent({ task }: { task: DownloadTask }): React.ReactElement {
  const t = useT()
  // The wanted-set arrives immediately in tasks:changed; diagnostics are
  // polled once a second. Reading the old diagnostic flag lost a second click
  // made before that poll and made successful selections appear to revert.
  const wanted = task.selectedFiles ? new Set(task.selectedFiles) : null
  const metadata = task.torrentInfo?.files ?? task.torrentFiles ?? []
  const files = metadata.map((file) => ({
    path: file.path,
    size: file.size,
    downloaded: 'downloaded' in file && typeof file.downloaded === 'number' ? file.downloaded : null,
    selected: !wanted || wanted.has(file.path)
  }))
  const [menu, setMenu] = useState<{ at: MenuPosition; path: string } | null>(null)
  /**
   * The row the user has clicked. `file.selected` is a different thing - it is
   * whether the swarm should be asked for that file at all - so highlighting
   * has to be its own state or clicking a row would look like changing what
   * gets downloaded.
   */
  const [active, setActive] = useState<string | null>(null)

  const openItem = async (path: string): Promise<void> => {
    try {
      if (!(await window.api.openTorrentItem(task.id, path))) {
        toast('info', t('fileNotOnDisk'))
      }
    } catch (error) {
      reportError(t('openTorrentFileFailed'), error)
    }
  }

  const revealItem = async (path: string): Promise<void> => {
    try {
      if (!(await window.api.revealTorrentItem(task.id, path))) {
        toast('info', t('fileNotOnDisk'))
      }
    } catch (error) {
      reportError(t('showTorrentFileFailed'), error)
    }
  }

  /**
   * Applies a new wanted-set. The list is rebuilt from the current one every
   * time rather than from a local copy, so the tick reflects what the engine
   * actually did - an empty selection is refused there, not here.
   */
  const applySelection = async (next: Set<string>): Promise<void> => {
    if (next.size === 0) {
      toast('info', t('keepOneFileHint'))
      return
    }
    try {
      if (!await window.api.setTorrentFiles(task.id, [...next])) {
        toast('info', t('torrentSelectionFailed'))
      }
    } catch (error) {
      reportError(t('torrentSelectionFailed'), error)
    }
  }

  const toggleFile = (path: string): void => {
    const next = new Set(files.filter((file) => file.selected).map((file) => file.path))
    if (next.has(path)) next.delete(path)
    else next.add(path)
    void applySelection(next)
  }

  const selectedCount = files.filter((file) => file.selected).length
  const startedFiles = files.filter((file) => (file.downloaded ?? 0) > 0)
  const columns = 'grid grid-cols-[18px_minmax(0,1fr)_64px_90px_104px] sm:grid-cols-[18px_18px_minmax(0,1fr)_76px_104px_152px] gap-2 px-3'

  return (
    <div className="text-[12px]">
      <div className="sticky top-0 z-10 border-b border-line bg-raised">
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <span className="text-muted">{t('selectedOfSize', { selected: selectedCount, total: files.length })}</span>
          <div className="flex gap-2">
            <GhostButton
              disabled={selectedCount === files.length}
              onClick={() => void applySelection(new Set(files.map((file) => file.path)))}
            >
              {t('selectAll')}
            </GhostButton>
            <GhostButton
              disabled={startedFiles.length === 0}
              onClick={() => void applySelection(new Set(startedFiles.map((file) => file.path)))}
            >
              {t('torrentOnlyStarted')}
            </GhostButton>
          </div>
        </div>
        <div className={columns + ' border-t border-line py-2 text-[10px] font-medium uppercase tracking-[0.4px] text-faint'}>
          <span className="sm:col-span-2" />
          <span>{t('colName')}</span>
          <span className="text-right">{t('colSize')}</span>
          <span>{t('colStatus')}</span>
          <span>{t('colProgress')}</span>
        </div>
      </div>
      {files.map((file) => {
        const pathParts = file.path.split(/[\\/]/)
        const name = pathParts.pop()
        const directory = pathParts.join('/')
        const fileProgress = file.size === 0 ? 100 : file.downloaded === null ? null : percent(file.downloaded, file.size)
        const complete = fileProgress === 100
        const fileStatus = complete ? 'done'
          : file.selected && task.status === 'downloading' && (file.downloaded ?? 0) > 0
            ? 'downloading'
            : 'paused'
        const statusLabel = !file.selected ? t('torrentFileSkipped')
          : complete ? t('statusDone')
          : fileStatus === 'downloading' ? t('statusDownloading')
          : task.status === 'paused' ? t('statusPaused')
          : fileProgress === 0 ? t('torrentFileWaiting')
          : t('torrentFileSelected')
        return (
          <div
            key={file.path}
            className={columns + ' items-center py-2.5 border-b border-line cursor-default select-none hover:bg-white/[0.035]'}
            style={active === file.path
              ? { background: 'var(--accent-soft)', boxShadow: 'inset 2px 0 0 var(--accent)' }
              : undefined}
            onMouseDown={() => setActive(file.path)}
            onDoubleClick={() => void openItem(file.path)}
            onContextMenu={(event) => {
              event.preventDefault()
              // Right-clicking a row acts on that row, so it becomes the
              // selected one too - otherwise the menu would refer to a file
              // other than the highlighted one.
              setActive(file.path)
              setMenu({ at: { x: event.clientX, y: event.clientY }, path: file.path })
            }}
          >
            <input
              type="checkbox"
              className="w-3.5 h-3.5 accent-[var(--accent)] cursor-pointer"
              checked={file.selected}
              aria-label={`${t(file.selected ? 'skipFile' : 'downloadFile')} · ${file.path}`}
              onChange={() => toggleFile(file.path)}
              // The row's own click handlers select and open; the box only ever
              // changes what is wanted.
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            />
            <span className="hidden sm:block">
              <FileIcon name={file.path} className="w-4 h-4" />
            </span>
            <span className={'truncate ' + (file.selected ? '' : 'text-muted')} title={file.path}>
              {name}
              {directory && <span className="ml-2 text-faint">{directory}</span>}
            </span>
            <span className="text-right tnum text-muted">{formatBytes(file.size)}</span>
            <span className={'truncate ' + (fileStatus === 'downloading' ? 'text-ink' : 'text-muted')} title={statusLabel}>
              {statusLabel}
            </span>
            <div className="flex items-center gap-2 min-w-0" title={formatBytes(file.downloaded)}>
              {fileProgress === null ? (
                <span className="ml-auto text-faint" title={t('torrentProgressUnavailable')}>—</span>
              ) : (
                <>
                  <ProgressBar percent={fileProgress} status={fileStatus} height={5} />
                  <span className="w-[46px] shrink-0 text-right tnum">
                    {(complete ? 100 : Math.min(fileProgress, 99.9)).toFixed(1)}%
                  </span>
                </>
              )}
            </div>
          </div>
        )
      })}
      {menu && (
        <ContextMenu
          at={menu.at}
          onClose={() => setMenu(null)}
          items={[
            { label: t('open'), onClick: () => void openItem(menu.path) },
            ...(isPlayableMediaExtension(menu.path)
              ? [
                  {
                    label: t('watchOpenExternal'),
                    onClick: () => {
                      void window.api
                        .watchExternal(task.id, menu.path)
                        .then((ok) => {
                          if (!ok) toast('info', t('watchExternalFailed'))
                        })
                        .catch((err) => reportError(t('watchExternalFailed'), err))
                    }
                  }
                ]
              : []),
            { label: t('showInExplorer'), onClick: () => void revealItem(menu.path) },
            {},
            {
              label: files.find((file) => file.path === menu.path)?.selected
                ? t('skipFile')
                : t('downloadFile'),
              onClick: () => toggleFile(menu.path)
            },
            {},
            {
              label: t('copyRelativePath'),
              onClick: () => void window.api.copyToClipboard(menu.path)
            }
          ]}
        />
      )}
    </div>
  )
}

function SectionLabel({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div className="text-[10.5px] font-semibold uppercase tracking-[0.5px] text-faint mb-2">
      {children}
    </div>
  )
}

function Overview({
  task,
  shownUrl,
  thumbnail,
  categoryLabel
}: {
  task: DownloadTask
  shownUrl: string
  thumbnail: string | null
  categoryLabel?: string
}): React.ReactElement {
  const t = useT()
  const done = task.size ? percent(task.received, task.size) : null

  return (
    <div className="shrink-0">
      <div className="flex items-start gap-4">
        {thumbnail && (
          <img
            src={thumbnail}
            alt=""
            draggable={false}
            className="w-[128px] h-[72px] rounded-lg object-cover border border-line shrink-0 bg-black/20"
          />
        )}
        <div className="flex-1 min-w-0">
          <div className="flex items-end justify-between gap-4 mb-2">
            <div className="tnum text-[13px]">
              <span className="font-semibold">{formatBytes(task.received)}</span>
              <span className="text-faint"> of {formatBytes(task.size)}</span>
              {done !== null && <span className="text-faint"> · {done.toFixed(1)}%</span>}
            </div>
            <div className="tnum text-[12px] text-right">
              {task.status === 'downloading' && (
                <>
                  <span style={{ color: 'var(--accent)' }} className="font-semibold">
                    {formatSpeed(task.speed)}
                  </span>
                  {task.eta !== null && <span className="text-faint"> · {formatEta(task.eta)} left</span>}
                </>
              )}
            </div>
          </div>

          <ProgressBar percent={done} status={task.status} height={8} />
        </div>
      </div>

      {categoryLabel !== undefined && <div className="mt-3 grid grid-cols-4 gap-3 text-[11.5px]">
        <Fact label={t('status')} value={task.status} />
        <Fact label={t('connections')} value={String(task.connections)} />
        <Fact label={t('category')} value={categoryLabel || '—'} />
        <Fact label={t('added')} value={formatWhen(task.createdAt)} />
        <Fact label={t('savedIn')} value={task.dir} wide />
        <Fact label={t('server')} value={shownUrl} wide />
      </div>}
    </div>
  )
}

function Fact({
  label,
  value,
  wide
}: {
  label: string
  value: string
  wide?: boolean
}): React.ReactElement {
  return (
    <div className={'min-w-0 ' + (wide ? 'col-span-2' : '')}>
      <div className="text-faint text-[10px] uppercase tracking-[0.4px]">{label}</div>
      <div className="truncate tnum" title={value}>
        {value}
      </div>
    </div>
  )
}

/**
 * The whole file as one strip, each segment drawn at its true offset and width.
 * This is what makes dynamic splitting visible: fast connections show up as
 * narrow blocks carved out of the tail of a slow one.
 */
function FileMap({ segments, size }: { segments: Segment[]; size: number }): React.ReactElement {
  return (
    <div className="relative w-full h-5 rounded-md overflow-hidden bg-white/[0.05] border border-line">
      {segments.map((segment) => {
        const end = segment.end < 0 ? size - 1 : segment.end
        const span = Math.max(1, end - segment.start + 1)
        const filled = Math.max(0, Math.min(span, segment.position - segment.start))

        return (
          <div
            key={segment.start}
            className="absolute inset-y-0 border-l border-black/40"
            style={{ left: (segment.start / size) * 100 + '%', width: (span / size) * 100 + '%' }}
            title={`${formatBytes(segment.start)} → ${formatBytes(end)}`}
          >
            <div
              className="h-full transition-[width] duration-200"
              style={{
                width: (filled / span) * 100 + '%',
                background: segment.active ? 'var(--grad)' : 'rgba(255,255,255,0.22)'
              }}
            />
          </div>
        )
      })}
    </div>
  )
}

function SegmentRow({
  index,
  segment,
  status
}: {
  index: number
  segment: Segment
  status: DownloadTask['status']
}): React.ReactElement {
  const t = useT()
  const end = segment.end
  const span = end < 0 ? null : end - segment.start + 1
  const written = segment.position - segment.start
  const pct = span ? Math.min(100, (written / span) * 100) : null

  return (
    <div className="flex items-center gap-2.5 text-[11px]">
      <span
        className={'w-1.5 h-1.5 rounded-full shrink-0 ' + (segment.active ? 'animate-pulse' : '')}
        style={{ background: segment.active ? barColor(status) : 'var(--color-faint)' }}
      />
      <span className="tnum text-faint w-5 shrink-0">{index + 1}</span>

      <span className="flex-1 min-w-0">
        <ProgressBar percent={pct} status={segment.active ? status : 'paused'} height={5} />
      </span>

      <span
        className="tnum text-faint w-[150px] text-right shrink-0"
        title={end < 0 ? t('streamingSegmentTitle') : t('byteRangeTitle')}
      >
        {end < 0 ? t('streaming') : `${formatBytes(segment.start)} – ${formatBytes(end)}`}
      </span>
      <span className="tnum w-[74px] text-right shrink-0">{formatBytes(written)}</span>
    </div>
  )
}

/**
 * Speed over the last minute. Redrawn on its own timer from a plain array kept
 * outside React state - the point of the chart is not to re-render the app 240
 * times a minute.
 */
function Sparkline({ id, live }: { id: string; live: boolean }): React.ReactElement {
  const [samples, setSamples] = useState<number[]>(() => speedHistory(id))

  useEffect(() => {
    setSamples(speedHistory(id))
    if (!live) return

    const timer = setInterval(() => setSamples(speedHistory(id)), 500)
    return () => clearInterval(timer)
  }, [id, live])

  const width = 100
  const height = 34
  const peak = Math.max(1, ...samples)

  // Anchored to the right edge so a fresh download grows into the chart rather
  // than stretching two samples across the whole width.
  const offset = HISTORY_SAMPLES - samples.length
  const points = samples
    .map((value, index) => {
      const x = ((offset + index) / (HISTORY_SAMPLES - 1)) * width
      const y = height - (value / peak) * (height - 2) - 1
      return x.toFixed(2) + ',' + y.toFixed(2)
    })
    .join(' ')

  return (
    <div className="relative rounded-lg border border-line bg-white/[0.02] px-2 pt-2 pb-1">
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="w-full h-[46px]">
        <defs>
          <linearGradient id="sparkFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--accent)" stopOpacity="0.35" />
            <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {samples.length > 1 && (
          <>
            <polygon
              points={`${points} ${width},${height} ${((offset / (HISTORY_SAMPLES - 1)) * width).toFixed(2)},${height}`}
              fill="url(#sparkFill)"
            />
            <polyline
              points={points}
              fill="none"
              stroke="var(--accent)"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          </>
        )}
      </svg>
      <div className="flex justify-between text-[10px] text-faint tnum">
        <span>60s ago</span>
        <span>peak {formatSpeed(peak)}</span>
        <span>now</span>
      </div>
    </div>
  )
}
