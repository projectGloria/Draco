import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ColumnId, DownloadTask, TaskStatus } from '@shared/types'
import { displaySource } from '@shared/display-source'
import { formatBytes, formatEta, formatPercent, formatSpeed, formatWhen, percent } from '../lib/format'
import { useThumbnail } from '../lib/icons'
import { instagramLink } from '@shared/instagram-link'
import { xProfileUrl } from '@shared/x-post'
import type { PlatformId } from '@shared/platform'
import type { DisplayRow, TaskGroup } from '@shared/groups'
import { isQuotaHold } from '@shared/quota'
import { moveQueueItem, orderedQueueIds } from '@shared/queue-order'
import { useApp } from '../store/app'
import { useProfileSessions, type ProfileSession } from '../store/profiles'
import { useT, type TKey } from '../i18n'
import { reportError, toast } from '../store/toasts'
import ContextMenu, { type MenuItem, type MenuPosition } from './ContextMenu'
import FileIcon, { SiteIcon } from './FileIcon'
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  ExportIcon,
  ExternalLinkIcon,
  FolderIcon,
  InfoIcon,
  InstagramIcon,
  LayersIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SortArrow,
  StopCircleIcon,
  TorrentIcon,
  TrashIcon,
  XIcon,
  YouTubeIcon
} from './Icons'
import ProgressBar from './ProgressBar'

/**
 * Column headings and status names, by translation key rather than by literal.
 *
 * The main window is the surface a language setting is actually judged on, so
 * these are the strings that have to move with it - the table is most of what
 * is on screen most of the time.
 */
const HEADING_KEYS: Record<ColumnId, TKey> = {
  name: 'colName',
  size: 'colSize',
  progress: 'colProgress',
  status: 'colStatus',
  eta: 'colEta',
  speed: 'colSpeed',
  queue: 'colQueue',
  added: 'colAdded',
  description: 'colDescription'
}

/** Numeric columns are right-aligned so their digits line up down the column. */
const RIGHT: ReadonlySet<ColumnId> = new Set<ColumnId>(['size', 'eta', 'speed'])
const ROW_HEIGHT = 30
const OVERSCAN_ROWS = 8

const STATUS_KEYS: Record<TaskStatus, TKey> = {
  queued: 'statusQueued',
  probing: 'statusProbing',
  downloading: 'statusDownloading',
  processing: 'statusProcessing',
  scanning: 'statusScanning',
  paused: 'statusPaused',
  done: 'statusDone',
  error: 'statusError',
  missing: 'statusMissing'
}

const STATUS_COLOR: Record<TaskStatus, string> = {
  queued: 'var(--color-faint)',
  probing: 'var(--accent)',
  downloading: 'var(--accent)',
  processing: 'var(--accent)',
  scanning: 'var(--color-warn)',
  paused: 'var(--color-faint)',
  done: 'var(--color-ok)',
  error: 'var(--color-err)',
  missing: 'var(--color-warn)'
}

/** Statuses whose `detail` describes work in progress rather than a stale note. */
const DETAIL_STATUSES = new Set<TaskStatus>(['queued', 'probing', 'downloading', 'processing', 'scanning'])

export default function DownloadTable({
  rows,
  display,
  onDetails,
  onGroupDetails,
  onDelete,
  onAddPlatform,
  onOpenProfile
}: {
  /** The flat task list, for selection ranges and keyboard commands. */
  rows: DownloadTask[]
  /**
   * The same list with groups collapsed, built once in `App` and shared with
   * the status bar - which used to run its own identical grouping pass.
   */
  display: DisplayRow[]
  onDetails(id: string): void
  /** Opens the group's properties window - the batch equivalent of a torrent's. */
  onGroupDetails(groupId: string): void
  onDelete(ids: string[]): void
  onAddPlatform?(platform: PlatformId): void
  onOpenProfile?(url: string): void
}): React.ReactElement {
  const t = useT()
  const settings = useApp((s) => s.settings)
  const queues = useApp((s) => s.queues)
  const sidebar = useApp((s) => s.sidebar)
  const activePlatform: PlatformId | null =
    sidebar === 'platform:youtube'
      ? 'youtube'
      : sidebar === 'platform:instagram'
        ? 'instagram'
        : sidebar === 'platform:x'
          ? 'x'
          : null
  const allProfileSessions = useProfileSessions((s) => s.sessions)
  const removeProfileSession = useProfileSessions((s) => s.removeSession)
  const platformSessions = useMemo(() => {
    if (!activePlatform) return []
    return Object.values(allProfileSessions)
      .filter((s) => s.platform === activePlatform)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [activePlatform, allProfileSessions])
  const activeQueue = queues.find((queue) => sidebar === `queue:${queue.id}`)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const selection = useApp((s) => s.selection)
  const clickRow = useApp((s) => s.clickRow)
  const selectAll = useApp((s) => s.selectAll)
  const setSelection = useApp((s) => s.setSelection)
  const setSort = useApp((s) => s.setSort)
  const setColumnWidth = useApp((s) => s.setColumnWidth)
  const toggleColumn = useApp((s) => s.toggleColumn)

  const [menu, setMenu] = useState<{ at: MenuPosition; items: MenuItem[] } | null>(null)
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0, width: 0 })
  const [focusRow, setFocusRow] = useState<number | null>(null)
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const rowsRef = useRef(rows)
  const displayRef = useRef(display)
  const selectionRef = useRef(selection)
  const queuesRef = useRef(queues)
  const onDetailsRef = useRef(onDetails)
  const onGroupDetailsRef = useRef(onGroupDetails)
  const onDeleteRef = useRef(onDelete)
  rowsRef.current = rows
  displayRef.current = display
  selectionRef.current = selection
  queuesRef.current = queues
  onDetailsRef.current = onDetails
  onGroupDetailsRef.current = onGroupDetails
  onDeleteRef.current = onDelete

  const columns = useMemo(() => {
    const width = viewport.width
    let visible = settings.columns.filter((column) => column.visible)
    if (width > 0 && width < 900) visible = visible.filter((column) => column.id !== 'added' && column.id !== 'description')
    if (width > 0 && width < 760) visible = visible.filter((column) => !['eta', 'speed', 'queue'].includes(column.id))
    if (width > 0 && width < 620) visible = visible.filter((column) => column.id !== 'size')
    if (width > 0 && width < 500) visible = visible.filter((column) => column.id !== 'status')
    const fixed = visible.reduce((sum, column) => sum + (column.id === 'name' ? 0 : column.width), 0)
    return visible.map((column) => column.id === 'name' && width > 0
      ? { ...column, width: Math.max(180, Math.min(column.width, width - fixed - 2)) }
      : column)
  }, [settings.columns, viewport.width])
  const columnIds = useMemo(() => columns.map((column) => column.id), [columns])
  const template = columns.map((c) => c.width + 'px').join(' ') + ' 1fr'
  const minWidth = columns.reduce((sum, c) => sum + c.width, 0)
  const selectedIds = useMemo(() => new Set(selection), [selection])
  const queueLabels = useMemo(
    () => new Map(queues.map((queue) => [queue.id, queue.name])),
    [queues]
  )
  const firstVisible = Math.max(0, Math.floor(Math.max(0, viewport.scrollTop - 32) / ROW_HEIGHT) - OVERSCAN_ROWS)
  const visibleCount = Math.ceil(viewport.height / ROW_HEIGHT) + OVERSCAN_ROWS * 2
  const lastVisible = Math.min(display.length, firstVisible + visibleCount)
  const visibleRows = display.slice(firstVisible, lastVisible)

  useEffect(() => {
    if (focusRow === null) return
    const target = body.current?.querySelector<HTMLElement>(`[data-row-index="${focusRow}"]`)
    if (target) {
      target.focus()
      setFocusRow(null)
    }
  }, [focusRow, firstVisible, lastVisible])

  const navigateRow = useCallback((index: number, key: string): void => {
    const next = key === 'Home' ? 0 : key === 'End' ? display.length - 1
      : Math.max(0, Math.min(display.length - 1, index + (key === 'ArrowDown' ? 1 : -1)))
    const container = body.current
    if (!container || next < 0) return
    const rowTop = 32 + next * ROW_HEIGHT
    if (rowTop < container.scrollTop + 32) container.scrollTop = Math.max(0, rowTop - 32)
    else if (rowTop + ROW_HEIGHT > container.scrollTop + container.clientHeight) {
      container.scrollTop = rowTop + ROW_HEIGHT - container.clientHeight
    }
    setViewport((current) => ({ ...current, scrollTop: container.scrollTop }))
    setFocusRow(next)
  }, [display.length])

  const hideTable = Boolean(activePlatform && platformSessions.length > 0 && rows.length === 0)

  useEffect(() => {
    if (hideTable) return
    const element = body.current
    if (!element) return
    const update = (): void => setViewport((current) => ({
      scrollTop: element.scrollTop,
      height: element.clientHeight || current.height,
      width: element.clientWidth || current.width
    }))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [hideTable])

  /* ---------------------------------------------------------------- */
  /* Column resizing                                                   */
  /* ---------------------------------------------------------------- */

  /** Tears down a drag still in progress; set while one is. */
  const dragCleanup = useRef<(() => void) | null>(null)
  // Unmounting mid-drag (the window switching views) would otherwise leave the
  // window listeners attached and the cursor stuck on col-resize.
  useEffect(() => () => dragCleanup.current?.(), [])

  const startResize = useCallback(
    (event: React.MouseEvent, id: ColumnId, startWidth: number) => {
      event.preventDefault()
      event.stopPropagation()
      dragCleanup.current?.()
      const startX = event.clientX
      let latest = startWidth
      let frame = 0

      const move = (moveEvent: MouseEvent): void => {
        latest = startWidth + (moveEvent.clientX - startX)
        // Mousemove can fire several times per frame. Each store write swaps
        // `settings`, which re-renders App and - through a new grid template -
        // every visible row, so one commit per painted frame is all that helps.
        if (!frame) {
          frame = requestAnimationFrame(() => {
            frame = 0
            setColumnWidth(id, latest)
          })
        }
      }
      const cleanup = (): void => {
        cancelAnimationFrame(frame)
        frame = 0
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', up)
        document.body.style.cursor = ''
        dragCleanup.current = null
      }
      const up = (): void => {
        // The cancelled frame may have held the final position.
        if (latest !== startWidth) setColumnWidth(id, latest)
        cleanup()
      }

      // The cursor is forced for the whole drag; otherwise it reverts the moment
      // the pointer leaves the 7px grip, which makes the drag feel dropped.
      document.body.style.cursor = 'col-resize'
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
      dragCleanup.current = cleanup
    },
    [setColumnWidth]
  )

  /* ---------------------------------------------------------------- */
  /* Keyboard                                                          */
  /* ---------------------------------------------------------------- */

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
      // A modal dialog owns the keyboard: Delete or Ctrl+A acting on the table
      // hidden behind it would remove rows the user cannot see.
      if (document.querySelector('[role="dialog"]')) return

      // Read through the refs: `rows` changes on every progress tick, and
      // depending on it re-subscribed this listener four times a second.
      if (event.key === 'a' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        selectAll(rowsRef.current)
        return
      }
      const selected = selectionRef.current
      if (event.key === 'Delete' && selected.length > 0) {
        event.preventDefault()
        onDeleteRef.current(selected)
        return
      }
      if (event.key === 'Escape') setSelection([])
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectAll, setSelection])

  /* ---------------------------------------------------------------- */
  /* Menus                                                             */
  /* ---------------------------------------------------------------- */

  function headerMenu(event: React.MouseEvent): void {
    event.preventDefault()
    setMenu({
      at: { x: event.clientX, y: event.clientY },
      items: settings.columns.map((column) => ({
        label: t(HEADING_KEYS[column.id]),
        checked: column.visible,
        // The name column is what identifies a row; hiding it would leave a
        // table of numbers with nothing to attach them to.
        disabled: column.id === 'name',
        onClick: () => toggleColumn(column.id)
      }))
    })
  }

  const selectTask = useCallback((task: DownloadTask, event: React.MouseEvent | React.KeyboardEvent): void => {
    if ('button' in event && event.button === 2) return
    clickRow(
      task.id,
      { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey },
      rowsRef.current
    )
  }, [clickRow])

  /**
   * Dragging a finished row out of Draco and onto another application - a chat
   * window, a folder, a mail composer.
   *
   * `preventDefault` is what hands the drag over: it cancels Chromium's own
   * HTML drag so the OS-level one main starts is the only drag in flight. Main
   * resolves the paths, so a row whose file has since moved simply produces no
   * drag rather than a drop of nothing.
   */
  const dragTask = useCallback((task: DownloadTask, event: React.DragEvent): void => {
    if (activeQueue) {
      event.stopPropagation()
      event.dataTransfer.setData('application/x-draco-queue-task', task.id)
      event.dataTransfer.effectAllowed = 'move'
      return
    }
    if (task.status !== 'done') return
    event.preventDefault()
    const selected = selectionRef.current
    window.api.startFileDrag(selected.includes(task.id) ? [...selected] : [task.id])
  }, [activeQueue])

  const dropTask = useCallback((task: DownloadTask, event: React.DragEvent): void => {
    if (!activeQueue) return
    event.preventDefault()
    event.stopPropagation()
    setDropTarget(null)
    const source = event.dataTransfer.getData('application/x-draco-queue-task')
    const ids = orderedQueueIds(activeQueue.taskIds, useApp.getState().tasks.filter((item) => item.queueId === activeQueue.id).map((item) => item.id))
    if (!ids.includes(source) || source === task.id) return
    void window.api.reorderQueue(activeQueue.id, moveQueueItem(ids, source, task.id))
      .catch((error) => reportError(t('queueSaveFailed'), error))
  }, [activeQueue, t])

  const handleDragOverRow = useCallback((taskId: string, event: React.DragEvent): void => {
    if (!activeQueue || !event.dataTransfer.types.includes('application/x-draco-queue-task')) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    setDropTarget(taskId)
    const container = body.current
    if (container) {
      const bounds = container.getBoundingClientRect()
      if (event.clientY < bounds.top + 50) container.scrollTop -= ROW_HEIGHT
      else if (event.clientY > bounds.bottom - 50) container.scrollTop += ROW_HEIGHT
    }
  }, [activeQueue])

  const handleDragEndRow = useCallback((): void => setDropTarget(null), [])

  /* ---------------------------------------------------------------- */
  /* Marquee (rubber-band) selection                                   */
  /* ---------------------------------------------------------------- */

  const marqueeCleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => marqueeCleanup.current?.(), [])

  const startMarquee = useCallback((event: React.MouseEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || activeQueue) return
    const target = event.target as HTMLElement
    if (target.closest('.download-header') || target.closest('.col-grip')) return
    // Let dragging an already-selected finished row trigger OS file drag-out.
    const rowEl = target.closest<HTMLElement>('[data-row-index]')
    if (rowEl && rowEl.getAttribute('aria-pressed') === 'true') return

    const container = body.current
    if (!container) return

    marqueeCleanup.current?.()
    const rect = container.getBoundingClientRect()
    const startX = event.clientX - rect.left + container.scrollLeft
    const startY = event.clientY - rect.top + container.scrollTop
    const additive = event.ctrlKey || event.metaKey || event.shiftKey
    const baseSelection = additive ? selectionRef.current : []
    let dragging = false

    const updateSelectionForRect = (minY: number, maxY: number): void => {
      const items = displayRef.current
      const headerHeight = 32
      const firstIdx = Math.max(0, Math.floor((minY - headerHeight) / ROW_HEIGHT))
      const lastIdx = Math.min(items.length - 1, Math.floor((maxY - headerHeight) / ROW_HEIGHT))
      const hitIds: string[] = []
      for (let i = firstIdx; i <= lastIdx; i++) {
        const entry = items[i]
        if (!entry) continue
        if (entry.kind === 'group') {
          for (const task of entry.group.tasks) hitIds.push(task.id)
        } else {
          hitIds.push(entry.task.id)
        }
      }
      setSelection(additive ? [...new Set([...baseSelection, ...hitIds])] : hitIds)
    }

    const onMove = (moveEvent: MouseEvent): void => {
      const box = container.getBoundingClientRect()
      if (moveEvent.clientY < box.top + 36) container.scrollTop -= ROW_HEIGHT
      else if (moveEvent.clientY > box.bottom - 24) container.scrollTop += ROW_HEIGHT

      const curX = Math.max(0, Math.min(container.scrollWidth, moveEvent.clientX - box.left + container.scrollLeft))
      const curY = Math.max(0, Math.min(container.scrollHeight, moveEvent.clientY - box.top + container.scrollTop))

      if (!dragging) {
        if (Math.hypot(curX - startX, curY - startY) < 4) return
        dragging = true
      }

      const left = Math.min(startX, curX)
      const top = Math.min(startY, curY)
      const width = Math.abs(curX - startX)
      const height = Math.abs(curY - startY)
      setMarquee({ left, top, width, height })
      updateSelectionForRect(top, top + height)
    }

    const cleanup = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      setMarquee(null)
      marqueeCleanup.current = null
    }

    const onUp = (): void => {
      cleanup()
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    marqueeCleanup.current = cleanup
  }, [activeQueue, setSelection])

  const openTask = useCallback((task: DownloadTask): void => {
    if (task.kind !== 'torrent' && task.status === 'done') {
      void window.api.openFile(task.id).catch((err) => reportError('Could not open the file', err))
    } else {
      onDetailsRef.current(task.id)
    }
  }, [])

  /**
   * Selecting a group selects the files in it, so the ordinary commands - pause,
   * delete, move to queue - reach every one of them without the group needing
   * commands of its own. A modifier adds to or removes from the selection the
   * way it does for a single row.
   */
  const selectGroup = useCallback((group: TaskGroup, event: React.MouseEvent | React.KeyboardEvent): void => {
    if ('button' in event && event.button === 2) return
    const ids = group.tasks.map((task) => task.id)
    const current = selectionRef.current
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      setSelection(ids.every((id) => current.includes(id))
        ? current.filter((id) => !ids.includes(id))
        : [...new Set([...current, ...ids])])
      return
    }
    setSelection(ids)
  }, [setSelection])

  /** What is inside a group is read in its properties window. */
  const openGroup = useCallback((group: TaskGroup): void => {
    onGroupDetailsRef.current(group.id)
  }, [])

  const groupMenu = useCallback((event: React.MouseEvent, group: TaskGroup): void => {
    event.preventDefault()
    const ids = group.tasks.map((task) => task.id)
    setSelection(ids)
    const running = group.tasks.some((task) => task.status === 'downloading' || task.status === 'probing' || task.status === 'queued' || task.status === 'processing' || task.status === 'scanning')
    const allDone = group.tasks.every((task) => task.status === 'done')

    const items: MenuItem[] = [
      ...(group.id.startsWith('site:')
        ? (() => {
            const entry =
              group.tasks.find((task) => task.filename.toLowerCase() === 'index.html' && task.status === 'done') ??
              group.tasks.find((task) => /\.html?$/i.test(task.filename) && task.status === 'done')
            return entry
              ? [
                  {
                    label: t('open'),
                    icon: <ExternalLinkIcon className="w-3.5 h-3.5" />,
                    onClick: () => void window.api.openFile(entry.id).catch((err) => reportError(t('openFileFailed'), err))
                  }
                ]
              : []
          })()
        : []),
      { label: t('propertiesCount', { count: ids.length }), icon: <InfoIcon className="w-3.5 h-3.5" />, onClick: () => onGroupDetailsRef.current(group.id) },
      {},
      ...(!allDone
        ? [
            {
              label: running ? t('stopCount', { count: ids.length }) : t('resumeCount', { count: ids.length }),
              icon: running ? <PauseIcon className="w-3.5 h-3.5" /> : <PlayIcon className="w-3.5 h-3.5" />,
              onClick: () => {
                const call = running ? window.api.pauseTasks(ids) : window.api.startTasks(ids)
                void call.catch((err) => reportError(t('commandFailed'), err))
              }
            }
          ]
        : []),
      {
        label: t('openFolder'),
        icon: <FolderIcon className="w-3.5 h-3.5" />,
        onClick: () => void window.api.revealFile(group.tasks[0].id)
          .catch((err) => reportError(t('openFolderFailed'), err))
      },
      {}
    ]

    if (!allDone) {
      for (const queue of queuesRef.current) {
        items.push({
          label: t('moveToQueue') + ': ' + queue.name,
          icon: <LayersIcon className="w-3.5 h-3.5" />,
          checked: group.tasks.every((task) => task.queueId === queue.id),
          onClick: () => void patchQueue(ids, queue.id, t('queueMoveFailed'))
        })
      }
      if (queuesRef.current.length > 0) {
        items.push({
          label: t('noQueue'),
          icon: <CloseIcon className="w-3.5 h-3.5" />,
          disabled: group.tasks.every((task) => !task.queueId),
          onClick: () => void patchQueue(ids, null, t('queueMoveFailed'))
        })
        items.push({})
      }
    }

    items.push({
      label: t('deleteCount', { count: ids.length }),
      icon: <TrashIcon className="w-3.5 h-3.5" />,
      danger: true,
      onClick: () => onDeleteRef.current(ids)
    })

    setMenu({ at: { x: event.clientX, y: event.clientY }, items })
  }, [setSelection, t])

  const rowMenu = useCallback((event: React.MouseEvent, task: DownloadTask): void => {
    event.preventDefault()
    const currentSelection = selectionRef.current
    const currentRows = rowsRef.current
    const currentQueues = queuesRef.current

    // Right-clicking outside the selection moves it, the way Explorer does.
    const ids = currentSelection.includes(task.id) ? currentSelection : [task.id]
    if (!currentSelection.includes(task.id)) setSelection([task.id])

    const selectedTasks = ids
      .map((id) => currentRows.find((r) => r.id === id))
      .filter((r): r is DownloadTask => r !== undefined)
    const running = selectedTasks.some((row) =>
      row.status === 'downloading' || row.status === 'probing' || row.status === 'queued' || row.status === 'processing' || row.status === 'scanning'
    )
    const allDone = selectedTasks.length > 0 && selectedTasks.every((row) => row.status === 'done')

    const items: MenuItem[] = [
      ...(!allDone
        ? [
            {
              label: running ? t('stop') : t('resume'),
              icon: running ? <PauseIcon className="w-3.5 h-3.5" /> : <PlayIcon className="w-3.5 h-3.5" />,
              onClick: () => {
                const call = running ? window.api.pauseTasks(ids) : window.api.startTasks(ids)
                void call.catch((err) => reportError(t('commandFailed'), err))
              }
            }
          ]
        : []),
      {
        label: t('redownload'),
        icon: <RefreshIcon className="w-3.5 h-3.5" />,
        onClick: () => void window.api.redownload(task.id).catch((err) => reportError(t('redownloadFailed'), err))
      },
      {},
      {
        label: t('open'),
        icon: <ExternalLinkIcon className="w-3.5 h-3.5" />,
        disabled: task.status !== 'done',
        onClick: () => void window.api.openFile(task.id).catch((err) => reportError(t('openFileFailed'), err))
      },
      {
        label: t('openFolder'),
        icon: <FolderIcon className="w-3.5 h-3.5" />,
        onClick: () => void window.api.revealFile(task.id).catch((err) => reportError(t('openFolderFailed'), err))
      },
      {
        label: t('copyUrl'),
        icon: <CopyIcon className="w-3.5 h-3.5" />,
        onClick: () => {
          void window.api.copyToClipboard(task.youtube?.pageUrl ?? task.url)
          toast('info', t('urlCopied'))
        }
      },
      {
        label: t('properties'),
        icon: <InfoIcon className="w-3.5 h-3.5" />,
        onClick: () => onDetailsRef.current(task.id)
      },
      {}
    ]

    // Only offered for a torrent that has finished, which is the only row that
    // can still be uploading. `stopSeeding` reports whether it actually was.
    if (task.kind === 'torrent' && task.status === 'done') {
      items.splice(1, 0, {
        label: t('stopSeeding'),
        icon: <StopCircleIcon className="w-3.5 h-3.5" />,
        onClick: () => {
          void window.api
            .stopSeeding(ids)
            .then((stopped) => toast('info', stopped ? t('seedingStopped') : t('notSeeding')))
            .catch((err) => reportError(t('stopSeedingFailed'), err))
        }
      })
    }

    if (!allDone) {
      for (const queue of currentQueues) {
        items.push({
          label: t('moveToQueue') + ': ' + queue.name,
          icon: <LayersIcon className="w-3.5 h-3.5" />,
          checked: ids.every((id) => currentRows.find((r) => r.id === id)?.queueId === queue.id),
          onClick: () => void patchQueue(ids, queue.id, t('queueMoveFailed'))
        })
      }
      if (currentQueues.length > 0) {
        items.push({
          label: t('noQueue'),
          icon: <CloseIcon className="w-3.5 h-3.5" />,
          disabled: ids.every((id) => !currentRows.find((r) => r.id === id)?.queueId),
          onClick: () => void patchQueue(ids, null, t('queueMoveFailed'))
        })
        items.push({})
      }
    }

    items.push({
      label: t('delete'),
      icon: <TrashIcon className="w-3.5 h-3.5" />,
      danger: true,
      onClick: () => onDeleteRef.current(ids)
    })

    setMenu({ at: { x: event.clientX, y: event.clientY }, items })
  }, [setSelection, t])

  const selectedTasks = useMemo(() => {
    if (selection.length <= 1) return []
    const byId = new Map(rows.map((row) => [row.id, row]))
    return selection.map((id) => byId.get(id)).filter((task): task is DownloadTask => Boolean(task))
  }, [selection, rows])
  const selectedRowCount = useMemo(() => {
    if (selection.length === 0) return 0
    let count = 0
    for (const row of display) {
      if (row.kind === 'group') {
        if (row.group.tasks.some((task) => selectedIds.has(task.id))) count++
      } else if (selectedIds.has(row.task.id)) {
        count++
      }
    }
    return count
  }, [display, selectedIds, selection.length])
  const selectedRunning = selectedTasks.some(
    (task) => task.status === 'downloading' || task.status === 'probing' || task.status === 'queued' || task.status === 'processing' || task.status === 'scanning'
  )
  const selectedResumable = selectedTasks.some(
    (task) => task.status === 'paused' || task.status === 'error' || task.status === 'missing'
  )
  const selectedTotalBytes = selectedTasks.reduce((sum, task) => sum + (task.size ?? task.expectedSize ?? 0), 0)

  /* ---------------------------------------------------------------- */

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col">
      {selectedRowCount > 1 && (
        <header className="h-[46px] shrink-0 px-4 border-b border-line bg-white/[0.02] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <CheckIcon className="w-4 h-4 text-[var(--accent)] shrink-0" />
            <div className="min-w-0">
              <div className="text-[12.5px] font-semibold truncate">
                {t('itemsSelected', { count: selectedRowCount })}
              </div>
              <div className="text-[10.5px] text-faint truncate">
                {selectedTotalBytes > 0 ? `${formatBytes(selectedTotalBytes)} · ` : ''}
                {t('multiSelectHint')}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {selectedResumable && (
              <button
                type="button"
                onClick={() => void window.api.startTasks(selection).catch((err) => reportError(t('resumeFailed'), err))}
                className="h-7 px-2.5 rounded-lg border border-line bg-white/[0.03] hover:bg-white/[0.08] text-[11.5px] font-medium text-ink flex items-center gap-1.5 transition-colors"
              >
                <PlayIcon className="w-3 h-3" />
                {t('resume')}
              </button>
            )}
            {selectedRunning && (
              <button
                type="button"
                onClick={() => void window.api.pauseTasks(selection).catch((err) => reportError(t('stopFailed'), err))}
                className="h-7 px-2.5 rounded-lg border border-line bg-white/[0.03] hover:bg-white/[0.08] text-[11.5px] font-medium text-ink flex items-center gap-1.5 transition-colors"
              >
                <PauseIcon className="w-3 h-3" />
                {t('stop')}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                void window.api
                  .exportDownloads(selection)
                  .then((count) => {
                    if (count > 0) toast('success', t('exportedCount', { count }))
                  })
                  .catch((err) => reportError(t('exportFailed'), err))
              }}
              className="h-7 px-2.5 rounded-lg border border-line bg-white/[0.03] hover:bg-white/[0.08] text-[11.5px] font-medium text-ink flex items-center gap-1.5 transition-colors"
            >
              <ExportIcon className="w-3.5 h-3.5" />
              {t('exportAsList')}
            </button>
            <button
              type="button"
              onClick={() => onDelete(selection)}
              className="h-7 px-2.5 rounded-lg border border-[rgba(248,113,113,0.3)] bg-[rgba(248,113,113,0.1)] hover:bg-[rgba(248,113,113,0.2)] text-[11.5px] font-medium text-err flex items-center gap-1.5 transition-colors"
            >
              <TrashIcon className="w-3.5 h-3.5" />
              {t('removeAll')}
            </button>
            <button
              type="button"
              onClick={() => setSelection([])}
              title={t('clearSelection')}
              className="h-7 w-7 rounded-lg grid place-items-center text-faint hover:text-ink hover:bg-white/[0.07] transition-colors"
            >
              <CloseIcon className="w-3.5 h-3.5" />
            </button>
          </div>
        </header>
      )}
      {activePlatform && platformSessions.length > 0 && (
        <FetchedProfilesStrip
          platform={activePlatform}
          sessions={platformSessions}
          onOpen={(url) => onOpenProfile?.(url)}
          onRemove={removeProfileSession}
          onAdd={onAddPlatform ? () => onAddPlatform(activePlatform) : undefined}
        />
      )}
      {hideTable ? (
        <div className="flex-1 min-h-0" />
      ) : (
      <div
        className="flex-1 min-h-0 overflow-auto relative"
        ref={body}
        onScroll={(event) => {
          // Read the element now, not inside the updater. React nulls
          // `currentTarget` once the handler returns, and a functional update is
          // free to run later - during the next render - by which time reaching
          // through the event throws and takes the whole table down with it.
          // A group expanding by forty-eight rows changes the scroll geometry in
          // one frame, which is exactly when that update gets deferred.
          const { scrollTop, clientHeight, clientWidth } = event.currentTarget
          setViewport((current) => ({
            scrollTop,
            height: current.height || clientHeight,
            width: current.width || clientWidth
          }))
        }}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            setSelection([])
          }
          startMarquee(event)
        }}
      >
        <div className="relative" style={{ minWidth }} onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            setSelection([])
          }
        }}>
          {/* Sticky so the headings stay put while a long list scrolls. */}
          <div
            className="grid sticky top-0 z-10 h-8 bg-surface border-b border-line-strong select-none"
            style={{ gridTemplateColumns: template }}
            onContextMenu={headerMenu}
          >
            {columns.map((column) => {
              const sorted = !activeQueue && settings.sortColumn === column.id
              return (
                <button
                  key={column.id}
                  type="button"
                  aria-label={activeQueue ? t('queueOrderHint') : t('sortBy', { column: t(HEADING_KEYS[column.id]) })}
                  aria-disabled={Boolean(activeQueue)}
                  className={
                    'download-header relative flex items-center gap-1.5 px-2.5 text-[11px] font-semibold uppercase ' +
                    'tracking-[0.4px] cursor-pointer transition-colors hover:text-ink ' +
                    (sorted ? 'text-ink' : 'text-faint') +
                    (RIGHT.has(column.id) ? ' justify-end' : '')
                  }
                  onClick={() => { if (!activeQueue) setSort(column.id) }}
                  title={activeQueue ? t('queueOrderHint') : t('sortBy', { column: t(HEADING_KEYS[column.id]) })}
                >
                  <span className="truncate">{t(HEADING_KEYS[column.id])}</span>
                  {sorted && (
                    <span style={{ color: 'var(--accent)' }}>
                      <SortArrow direction={settings.sortDirection} />
                    </span>
                  )}
                  <span
                    className="col-grip"
                    onMouseDown={(event) => startResize(event, column.id, column.width)}
                    onClick={(event) => event.stopPropagation()}
                  />
                </button>
              )
            })}
            <div />
          </div>

          {rows.length === 0 ? (
            <EmptyState sidebar={sidebar} onAddPlatform={onAddPlatform} />
          ) : (
            <div className="relative" style={{ height: display.length * ROW_HEIGHT }}>
              {visibleRows.map((row, offset) => row.kind === 'group' ? (
                <GroupRow
                  key={row.group.id}
                  group={row.group}
                  columns={columnIds}
                  template={template}
                  index={firstVisible + offset}
                  top={(firstVisible + offset) * ROW_HEIGHT}
                  selected={row.group.tasks.every((task) => selectedIds.has(task.id))}
                  queueLabel={row.group.summary.queueId ? queueLabels.get(row.group.summary.queueId) ?? '' : ''}
                  statusLabel={t(STATUS_KEYS[row.group.summary.status])}
                  ariaLabel={t('groupRowLabel', { name: row.group.name, count: row.group.tasks.length, status: t(STATUS_KEYS[row.group.summary.status]) })}
                  hint={t('groupRowHint')}
                  onSelect={selectGroup}
                  onOpen={openGroup}
                  onMenu={groupMenu}
                  onNavigate={navigateRow}
                />
              ) : (
                <Row
                  key={row.task.id}
                  task={row.task}
                  columns={columnIds}
                  template={template}
                  index={firstVisible + offset}
                  top={(firstVisible + offset) * ROW_HEIGHT}
                  selected={selectedIds.has(row.task.id)}
                  queueLabel={row.task.queueId ? queueLabels.get(row.task.queueId) ?? '' : ''}
                  statusLabel={t(STATUS_KEYS[row.task.status])}
                  ariaLabel={t('taskRowLabel', { name: row.task.filename, status: t(STATUS_KEYS[row.task.status]) })}
                  onSelect={selectTask}
                  onDragStart={dragTask}
                  reorderable={Boolean(activeQueue)}
                  dropTarget={dropTarget === row.task.id}
                  onDragOver={handleDragOverRow}
                  onDrop={dropTask}
                  onDragEnd={handleDragEndRow}
                  onOpen={openTask}
                  onMenu={rowMenu}
                  onNavigate={navigateRow}
                />
              ))}
            </div>
          )}
          {marquee && (
            <div
              className="pointer-events-none absolute z-20 rounded-[2px] border border-[var(--accent)]"
              style={{
                left: marquee.left,
                top: marquee.top,
                width: marquee.width,
                height: marquee.height,
                background: 'color-mix(in srgb, var(--accent) 18%, transparent)'
              }}
            />
          )}
        </div>
      </div>
      )}

      {menu && <ContextMenu at={menu.at} items={menu.items} onClose={() => setMenu(null)} />}
    </div>
  )
}

const GroupRow = memo(function GroupRow({
  group,
  columns,
  template,
  index,
  top,
  selected,
  queueLabel,
  statusLabel,
  ariaLabel,
  hint,
  onSelect,
  onOpen,
  onMenu,
  onNavigate
}: {
  group: TaskGroup
  columns: ColumnId[]
  template: string
  index: number
  top: number
  selected: boolean
  queueLabel: string
  statusLabel: string
  ariaLabel: string
  hint: string
  onSelect(group: TaskGroup, event: React.MouseEvent | React.KeyboardEvent): void
  onOpen(group: TaskGroup): void
  onMenu(event: React.MouseEvent, group: TaskGroup): void
  onNavigate(index: number, key: string): void
}): React.ReactElement {
  const sourceUrl = group.summary.sourceUrl ?? group.summary.youtube?.pageUrl ?? group.summary.url
  const showAvatar = Boolean(
    group.summary.thumbnailUrl &&
    (instagramLink(sourceUrl) || xProfileUrl(sourceUrl) || Boolean(group.summary.youtube))
  )
  const avatar = useThumbnail(showAvatar ? group.summary.thumbnailUrl ?? null : null)

  return (
    <div
      className="download-row absolute left-0 right-0 h-[30px] border-b border-line grid select-none cursor-pointer"
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={ariaLabel}
      data-row-index={index}
      style={{
        gridTemplateColumns: template,
        transform: `translateY(${top}px)`,
        background: selected ? 'var(--accent-soft)' : 'rgba(56, 189, 248, 0.07)',
        boxShadow: 'inset 2px 0 0 var(--accent)',
        borderTopColor: 'var(--accent-line)'
      }}
      onMouseDown={(event) => onSelect(group, event)}
      onDoubleClick={() => onOpen(group)}
      onContextMenu={(event) => onMenu(event, group)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') { event.preventDefault(); onOpen(group) }
        else if (event.key === ' ') { event.preventDefault(); onSelect(group, event) }
        else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          event.preventDefault()
          onNavigate(index, event.key)
        }
      }}
      title={`${ariaLabel}\n${hint}`}
    >
      {columns.map((id) => id === 'name' ? (
        <div key={id} className="px-2.5 text-[12px] truncate min-w-0 flex items-center gap-2">
          <span className="shrink-0 flex items-center gap-1.5">
            <SiteIcon
              url={sourceUrl}
              className="w-4 h-4 shrink-0"
            />
            {showAvatar && avatar && (
              <img
                src={avatar}
                alt=""
                draggable={false}
                className="w-[18px] h-[18px] rounded-full object-cover border border-line shrink-0"
              />
            )}
          </span>
          <span className="truncate font-medium text-[var(--accent)]">{group.name}</span>
          <span className="shrink-0 tnum text-[11px] text-faint">{group.tasks.length} files</span>
        </div>
      ) : (
        <Cell
          key={id}
          id={id}
          task={group.summary}
          queueLabel={queueLabel}
          statusLabel={statusLabel}
        />
      ))}
      <div />
    </div>
  )
})

async function patchQueue(ids: string[], queueId: string | null, errorMessage: string): Promise<void> {
  try {
    // One call for the whole selection: main pauses, moves, persists and
    // broadcasts once, instead of a round trip and a full re-sort per row
    // that could stop halfway through the group.
    await window.api.setTaskQueue(ids, queueId)
  } catch (err) {
    reportError(errorMessage, err)
  }
}

const Row = memo(function Row({
  task,
  columns,
  template,
  index,
  top,
  selected,
  queueLabel,
  statusLabel,
  ariaLabel,
  onSelect,
  onDragStart,
  reorderable,
  dropTarget,
  onDragOver,
  onDrop,
  onDragEnd,
  onOpen,
  onMenu,
  onNavigate
}: {
  task: DownloadTask
  columns: ColumnId[]
  template: string
  index: number
  top: number
  selected: boolean
  queueLabel: string
  statusLabel: string
  ariaLabel: string
  onSelect(task: DownloadTask, event: React.MouseEvent | React.KeyboardEvent): void
  onDragStart(task: DownloadTask, event: React.DragEvent): void
  reorderable: boolean
  dropTarget: boolean
  onDragOver(taskId: string, event: React.DragEvent): void
  onDrop(task: DownloadTask, event: React.DragEvent): void
  onDragEnd(): void
  onOpen(task: DownloadTask): void
  onMenu(event: React.MouseEvent, task: DownloadTask): void
  onNavigate(index: number, key: string): void
}): React.ReactElement {
  return (
    <div
      className="download-row absolute left-0 right-0 h-[30px] border-b border-line grid select-none"
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={ariaLabel}
      data-row-index={index}
      style={{
        gridTemplateColumns: template,
        transform: `translateY(${top}px)`,
        background: selected ? 'var(--accent-soft)' : undefined,
        boxShadow: dropTarget ? 'inset 0 2px 0 var(--accent)' : selected ? 'inset 2px 0 0 var(--accent)' : undefined,
        cursor: reorderable ? 'grab' : undefined
      }}
      draggable={reorderable || (task.status === 'done' && selected)}
      onDragOver={(event) => onDragOver(task.id, event)}
      onDrop={(event) => onDrop(task, event)}
      onDragEnd={onDragEnd}
      onDragStart={(event) => onDragStart(task, event)}
      onMouseDown={(event) => onSelect(task, event)}
      onDoubleClick={() => onOpen(task)}
      onContextMenu={(event) => onMenu(event, task)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') { event.preventDefault(); onOpen(task) }
        else if (event.key === ' ') { event.preventDefault(); onSelect(task, event) }
        else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          event.preventDefault()
          onNavigate(index, event.key)
        }
      }}
    >
      {columns.map((id) => (
        <Cell
          key={id}
          id={id}
          task={task}
          queueLabel={queueLabel}
          statusLabel={statusLabel}
        />
      ))}
      <div />
    </div>
  )
})

function Cell({
  id,
  task,
  queueLabel,
  statusLabel
}: {
  id: ColumnId
  task: DownloadTask
  queueLabel: string
  statusLabel: string
}): React.ReactElement {
  const base =
    'px-2.5 text-[12px] truncate min-w-0 flex items-center ' +
    (RIGHT.has(id) ? 'justify-end text-right tnum ' : '')

  switch (id) {
    case 'name':
      return (
        <div className={base + ' flex items-center gap-2'} title={task.filename + '\n' + displaySource(task.url)}>
          <span className="shrink-0 flex items-center gap-1.5">
            {task.kind === 'torrent' ? (
              <span className="text-[var(--accent)]" title="Torrent source">
                <TorrentIcon className="w-4 h-4" />
              </span>
            ) : (
              <SiteIcon url={task.sourceUrl ?? task.youtube?.pageUrl ?? task.url} className="w-4 h-4" />
            )}
            <FileIcon
              name={task.kind === 'torrent' ? representativeTorrentFile(task) : task.filename}
              className="w-4 h-4"
            />
          </span>
          <span className="truncate">{task.filename}</span>
        </div>
      )

    case 'size':
      return <div className={base}>{formatBytes(task.size ?? task.expectedSize ?? null)}</div>

    case 'progress':
      return (
        <div className={base + ' flex items-center gap-2'}>
          <ProgressBar
            percent={task.size ? percent(task.received, task.size) : task.status === 'done' ? 100 : null}
            status={task.status}
          />
          <span className="tnum text-[11px] text-faint w-[42px] text-right shrink-0">
            {task.size ? formatPercent(task.received, task.size) : formatBytes(task.received)}
          </span>
        </div>
      )

    case 'status': {
      /*
       * A task the transfer budget parked is `paused` with an explanatory
       * detail, which is correct - but it drew the same grey dot as a pause
       * somebody chose, so an overnight queue held by its own quota read as one
       * the user had stopped. It is waiting on something, not idle, so it takes
       * the warning colour.
       */
      const heldByQuota = isQuotaHold(task.status, task.detail)
      // A detail describes live work ("4635 pieces", "restarting from zero").
      // Once the task stops it is history, and drawing it in place of "Paused"
      // made a stopped row read as if it were still busy.
      const detail = heldByQuota || DETAIL_STATUSES.has(task.status) ? task.detail : null
      return (
        <div
          className={base + ' flex items-center gap-2'}
          title={task.error ?? detail ?? statusLabel}
        >
          <span
            className={
              'w-1.5 h-1.5 rounded-full shrink-0 ' +
              (task.status === 'downloading' || task.status === 'probing' || task.status === 'processing' || task.status === 'scanning' ? 'animate-pulse' : '')
            }
            style={{ background: heldByQuota ? 'var(--color-warn)' : STATUS_COLOR[task.status] }}
          />
          <span
            className="truncate"
            style={{
              color: task.status === 'error'
                ? 'var(--color-err)'
                : heldByQuota ? 'var(--color-warn)' : undefined
            }}
          >
            {task.status === 'error' && task.error
              ? task.error
              : /* The detail says what a long stage is actually doing - fetching
                   ffmpeg, muxing - which "Downloading" on its own does not. */
                (detail ?? statusLabel)}
            {task.isCatMode ? ' 🎭' : ''}
          </span>
        </div>
      )
    }

    /*
     * Both read the figure rather than the status label. A stream fetched as
     * separate video and audio parts stays `probing` until its parts are past
     * their own probe, and gating on the label left these columns blank for the
     * whole transfer. The engine zeroes speed and nulls eta on pause, error and
     * completion, so the value alone says whether there is anything to show.
     */
    case 'eta':
      return <div className={base}>{formatEta(task.eta)}</div>

    case 'speed':
      return (
        <div className={base} style={{ color: task.speed > 0 ? 'var(--accent)' : undefined }}>
          {formatSpeed(task.speed)}
        </div>
      )

    case 'queue':
      return <div className={base + ' text-muted'}>{queueLabel}</div>

    case 'added':
      return <div className={base + ' text-muted tnum'}>{formatWhen(task.createdAt)}</div>

    case 'description':
    default:
      return (
        <div className={base + ' text-muted'} title={task.description}>
          {task.description}
        </div>
      )
  }
}

function representativeTorrentFile(task: DownloadTask): string {
  const selected = task.selectedFiles ? new Set(task.selectedFiles) : null
  const files = task.torrentInfo?.files ?? task.torrentFiles ?? []
  const largest = files
    .filter((file) => !selected || selected.has(file.path))
    .reduce<(typeof files)[number] | undefined>(
      (current, file) => !current || file.size > current.size ? file : current,
      undefined
    )
  return largest?.path ?? task.selectedFiles?.find((path) => /\.[a-z0-9]{1,10}$/i.test(path)) ?? task.filename
}

const PLATFORM_META: Record<PlatformId, { label: string; Icon: React.ComponentType<{ className?: string }> }> = {
  youtube: { label: 'YouTube', Icon: YouTubeIcon },
  instagram: { label: 'Instagram', Icon: InstagramIcon },
  x: { label: 'Twitter', Icon: XIcon }
}

function FetchedProfilesStrip({
  platform,
  sessions,
  onOpen,
  onRemove,
  onAdd
}: {
  platform: PlatformId
  sessions: ProfileSession[]
  onOpen(url: string): void
  onRemove(key: string): void
  onAdd?(): void
}): React.ReactElement {
  const t = useT()
  const { label, Icon } = PLATFORM_META[platform]

  return (
    <section className="shrink-0 border-b border-line bg-white/[0.018] px-4 py-3">
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.45px] text-faint">
          <Icon className="w-3.5 h-3.5" />
          <span>{t('fetchedProfilesHeading', { platform: label })}</span>
          <span className="tnum px-1.5 py-px rounded-full bg-white/[0.06] text-[10px]">
            {sessions.length}
          </span>
        </div>
        {onAdd && (
          <button
            type="button"
            onClick={onAdd}
            className="h-7 px-2.5 rounded-lg border border-line bg-white/[0.03] hover:bg-white/[0.08] hover:border-[var(--accent-line)] text-[11.5px] font-medium text-ink inline-flex items-center gap-1.5 transition-colors"
          >
            <PlusIcon className="w-3 h-3" />
            {t('addPlatformAction', { platform: label })}
          </button>
        )}
      </div>

      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2 max-h-[210px] overflow-y-auto pr-0.5">
        {sessions.map((session) => (
          <FetchedProfileCard
            key={session.key}
            session={session}
            Icon={Icon}
            onOpen={() => onOpen(session.url)}
            onRemove={() => onRemove(session.key)}
          />
        ))}
      </div>
    </section>
  )
}

const FetchedProfileCard = memo(function FetchedProfileCard({
  session,
  Icon,
  onOpen,
  onRemove
}: {
  session: ProfileSession
  Icon: React.ComponentType<{ className?: string }>
  onOpen(): void
  onRemove(): void
}): React.ReactElement {
  const t = useT()
  const avatar = useThumbnail(session.profile.avatarUrl)

  const statusText =
    session.status === 'fetching'
      ? session.limit
        ? t('fetchingShortLimit', { count: session.postCount, limit: session.limit })
        : t('fetchingShort', { count: session.postCount })
      : session.status === 'error'
        ? t('statusError')
        : t('cachedItemsCount', { count: session.variants.length })

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
      title={`${session.profile.displayName} (@${session.profile.username})\n${session.profile.url}`}
      className="group relative flex items-center gap-2.5 px-2.5 py-2 rounded-xl border border-line bg-white/[0.025] hover:bg-white/[0.06] hover:border-[var(--accent-line)] transition-all cursor-pointer text-left"
    >
      <div className="w-9 h-9 rounded-full bg-black/30 border border-line overflow-hidden grid place-items-center shrink-0 text-muted">
        {avatar ? (
          <img src={avatar} alt="" draggable={false} className="w-full h-full object-cover" />
        ) : (
          <Icon className="w-4 h-4" />
        )}
      </div>

      <div className="min-w-0 flex-1 pr-5">
        <div className="text-[12px] font-semibold text-ink truncate">
          {session.profile.displayName || session.profile.username}
        </div>
        <div className="text-[10.5px] text-faint flex items-center gap-1.5 truncate mt-0.5">
          {session.status === 'fetching' && (
            <span className="w-2.5 h-2.5 rounded-full border-2 border-faint border-t-[var(--accent)] animate-spin shrink-0" />
          )}
          <span className={session.status === 'error' ? 'text-warn truncate' : 'truncate tnum'}>
            @{session.profile.username} · {statusText}
          </span>
        </div>
      </div>

      <button
        type="button"
        aria-label={t('remove')}
        title={t('remove')}
        onClick={(event) => {
          event.stopPropagation()
          onRemove()
        }}
        className="absolute top-1.5 right-1.5 w-5 h-5 rounded-md grid place-items-center text-faint opacity-0 group-hover:opacity-100 hover:text-ink hover:bg-white/[0.1] transition-all"
      >
        <CloseIcon className="w-3 h-3" />
      </button>
    </div>
  )
})

function EmptyState({
  sidebar,
  onAddPlatform
}: {
  sidebar: string
  onAddPlatform?(platform: PlatformId): void
}): React.ReactElement {
  const t = useT()
  const platform: PlatformId | null =
    sidebar === 'platform:youtube'
      ? 'youtube'
      : sidebar === 'platform:instagram'
        ? 'instagram'
        : sidebar === 'platform:x'
          ? 'x'
          : null

  if (platform && onAddPlatform) {
    const { label, Icon } = PLATFORM_META[platform]
    return (
      <div className="py-24 grid place-items-center text-center fade-up">
        <button
          type="button"
          onClick={() => onAddPlatform(platform)}
          className="group flex flex-col items-center gap-3 px-8 py-6 rounded-2xl border border-line bg-white/[0.02] hover:bg-white/[0.05] hover:border-[var(--accent-line)] active:scale-[0.98] transition-all cursor-pointer"
        >
          <div className="relative">
            <div
              className="w-14 h-14 rounded-2xl grid place-items-center transition-colors"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <Icon className="w-7 h-7" />
            </div>
            <span
              className="absolute -right-1.5 -bottom-1.5 w-6 h-6 rounded-full grid place-items-center text-white shadow-sm border-2 border-[var(--color-ground)]"
              style={{ background: 'var(--accent)' }}
            >
              <PlusIcon className="w-3.5 h-3.5" />
            </span>
          </div>
          <span className="text-[13px] font-semibold text-ink">
            {t('addPlatformAction', { platform: label })}
          </span>
        </button>
      </div>
    )
  }

  return (
    <div className="py-20 grid place-items-center text-center fade-up">
      <div
        className="w-12 h-12 rounded-2xl grid place-items-center mb-3"
        style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
      >
        <DownloadIcon className="w-6 h-6" />
      </div>
      <p className="text-[13px] font-semibold">{t('noDownloads')}</p>
      <p className="text-[12px] text-faint mt-1 max-w-[320px] leading-relaxed">{t('noDownloadsHint')}</p>
      {/* An empty list is exactly where someone arriving from another machine
          is standing, and the row menu that offers this is unreachable when
          there are no rows to right-click. */}
      <button
        type="button"
        className="mt-3 text-[11.5px] text-muted hover:text-ink underline underline-offset-2"
        onClick={() => {
          void window.api
            .importDownloads()
            .then((count) => {
              if (count > 0) toast('success', t('importedCount', { count }))
            })
            .catch((err) => reportError(t('importFailed'), err))
        }}
      >
        {t('importList')}
      </button>
    </div>
  )
}
