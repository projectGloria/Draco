import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type {
  BootstrapState,
  Category,
  ConnectionAnalysisProgress,
  CookieCheckProgress,
  DownloadTask,
  MediaAudioTrack,
  NewDownload,
  PendingAction,
  PlaylistProgress,
  ProfileFetchProgress,
  Queue,
  RendererApi,
  TaskPatch,
  RequestHeaders,
  Settings,
  TaskProgress,
  Toast,
  ToolStatus
} from '@shared/types'

/**
 * The only surface the renderer gets. There is no Node, no fs and no child
 * process on the other side of this bridge - every capability is an explicit
 * channel listed here and in `main/ipc.ts`.
 */

/** Wraps a subscription so components can unsubscribe on unmount. */
function subscribe<T>(channel: string, cb: (value: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, value: T): void => cb(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: RendererApi = {
  /* bootstrap */
  onBootstrap: (cb) => subscribe<BootstrapState>('bootstrap:state', cb),
  bootstrapRetry: () => ipcRenderer.invoke('bootstrap:retry'),
  bootstrapContinue: () => ipcRenderer.invoke('bootstrap:continue'),

  /* tasks */
  listTasks: () => ipcRenderer.invoke('tasks:list'),
  getTask: (id: string) => ipcRenderer.invoke('tasks:get', id),
  taskDetail: (id: string) => ipcRenderer.invoke('tasks:detail', id),
  addDownload: (input: NewDownload) => ipcRenderer.invoke('tasks:add', input),
  addDownloads: (inputs: NewDownload[]) => ipcRenderer.invoke('tasks:addMany', inputs),
  probe: (url: string, headers?: RequestHeaders) => ipcRenderer.invoke('tasks:probe', url, headers),
  resolveYouTube: (url: string) => ipcRenderer.invoke('youtube:resolve', url),
  resolvePlaylist: (url: string) => ipcRenderer.invoke('youtube:playlist', url),
  addPlaylist: (input) => ipcRenderer.invoke('youtube:addPlaylist', input),
  cancelPlaylist: (groupId: string) => ipcRenderer.invoke('youtube:cancelPlaylist', groupId),
  onPlaylistProgress: (cb) => subscribe<PlaylistProgress>('playlist:progress', cb),
  resolveMediaPage: (url: string, headers?: RequestHeaders) => ipcRenderer.invoke('media:resolvePage', url, headers),
  startProfileStream: (url: string, limit: number | null) =>
    ipcRenderer.invoke('profile:start', url, limit),
  stopProfileStream: (sessionId: string) => ipcRenderer.invoke('profile:stop', sessionId),
  onProfileProgress: (cb) => subscribe<ProfileFetchProgress>('profile:progress', cb),
  listClipboardItems: () => ipcRenderer.invoke('clipboard:list'),
  retryClipboardItem: (id: string) => ipcRenderer.invoke('clipboard:retry', id),
  removeClipboardItem: (id: string) => ipcRenderer.invoke('clipboard:remove', id),
  onClipboardItemsChanged: (cb) => subscribe('clipboard:changed', cb),
  startTasks: (ids: string[]) => ipcRenderer.invoke('tasks:start', ids),
  pauseTasks: (ids: string[]) => ipcRenderer.invoke('tasks:pause', ids),
  pauseAll: () => ipcRenderer.invoke('tasks:pauseAll'),
  removeTasks: (ids: string[], deleteFiles: boolean) =>
    ipcRenderer.invoke('tasks:remove', ids, deleteFiles),
  removeCompleted: () => ipcRenderer.invoke('tasks:removeCompleted'),
  findDuplicate: (input) => ipcRenderer.invoke('tasks:findDuplicate', input),
  exportDownloads: (ids) => ipcRenderer.invoke('tasks:export', ids),
  importDownloads: () => ipcRenderer.invoke('tasks:import'),
  updateTask: (id: string, patch: TaskPatch) =>
    ipcRenderer.invoke('tasks:update', id, patch),
  setTaskQueue: (ids: string[], queueId: string | null) =>
    ipcRenderer.invoke('tasks:setQueue', ids, queueId),
  redownload: (id: string) => ipcRenderer.invoke('tasks:redownload', id),
  openFile: (id: string) => ipcRenderer.invoke('tasks:open', id),
  revealFile: (id: string) => ipcRenderer.invoke('tasks:reveal', id),
  openTorrentItem: (id: string, path: string) => ipcRenderer.invoke('tasks:openTorrentItem', id, path),
  watchExternal: (id: string, torrentFilePath?: string) => ipcRenderer.invoke('tasks:watchExternal', id, torrentFilePath),
  stopSeeding: (ids: string[]) => ipcRenderer.invoke('tasks:stopSeeding', ids),
  listSeeding: () => ipcRenderer.invoke('tasks:seeding'),
  setTorrentFiles: (id: string, paths: string[]) => ipcRenderer.invoke('tasks:setTorrentFiles', id, paths),
  // A dropped File carries no readable path of its own any more; only the
  // preload can ask Chromium what it was. Main still decides what the path is
  // allowed to be - this hands over a string, not a capability.
  pathForDroppedFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  openTorrentFiles: (paths: string[]) => ipcRenderer.invoke('shell:openFiles', paths),
  // Fire-and-forget on purpose: `startDrag` only works while the dragstart it
  // belongs to is still on the stack, so there is nothing to await.
  startFileDrag: (ids: string[]) => ipcRenderer.send('tasks:startDrag', ids),
  revealTorrentItem: (id: string, path: string) => ipcRenderer.invoke('tasks:revealTorrentItem', id, path),
  onTasksChanged: (cb) => subscribe<DownloadTask[]>('tasks:changed', cb),
  onProgress: (cb) => subscribe<TaskProgress[]>('tasks:progress', cb),

  /* the confirm window */
  getHandoff: (id: string) => ipcRenderer.invoke('handoff:get', id),
  acceptHandoff: (id: string, input: NewDownload) =>
    ipcRenderer.invoke('handoff:accept', id, input),
  resolveHandoffMedia: (id: string) => ipcRenderer.invoke('handoff:resolveMedia', id),
  acceptHandoffMedia: (id: string, opts: { variantUrl: string; filename: string; dir?: string; categoryId?: string; queueId?: string; audioUrl?: string | null; audioTracks?: MediaAudioTrack[]; youtube?: { videoFormatId: string; audioFormatId?: string | null; role?: 'video' | 'audio' } }) =>
    ipcRenderer.invoke('handoff:acceptMedia', id, opts),
  dismissHandoff: (id: string) => ipcRenderer.invoke('handoff:dismiss', id),
  getYouTubePrimeStatus: (pageUrl: string) => ipcRenderer.invoke('youtube:primeStatus', pageUrl),

  /* categories */
  listCategories: () => ipcRenderer.invoke('categories:list'),
  saveCategories: (categories: Category[]) => ipcRenderer.invoke('categories:save', categories),

  /* queues */
  listQueues: () => ipcRenderer.invoke('queues:list'),
  saveQueue: (queue: Queue) => ipcRenderer.invoke('queues:save', queue),
  reorderQueue: (id, taskIds) => ipcRenderer.invoke('queues:reorder', id, taskIds),
  removeQueue: (id: string) => ipcRenderer.invoke('queues:remove', id),
  startQueue: (id: string) => ipcRenderer.invoke('queues:start', id),
  stopQueue: (id: string) => ipcRenderer.invoke('queues:stop', id),
  onQueuesChanged: (cb) => subscribe<Queue[]>('queues:changed', cb),
  onPendingAction: (cb) => subscribe<PendingAction | null>('queues:pending', cb),
  cancelPendingAction: () => ipcRenderer.invoke('queues:cancelPending'),

  /* settings and integration */
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch: Partial<Settings>) => ipcRenderer.invoke('settings:save', patch),
  chooseDirectory: (current?: string) => ipcRenderer.invoke('settings:chooseDirectory', current),
  getIntegration: () => ipcRenderer.invoke('integration:get'),
  registerIntegration: () => ipcRenderer.invoke('integration:register'),
  takePendingOpens: () => ipcRenderer.invoke('shell:takePending'),
  onShellOpen: (cb) => subscribe('shell:open', () => cb()),
  chooseTorrentFile: () => ipcRenderer.invoke('torrent:chooseFile'),
  listCredentials: () => ipcRenderer.invoke('credentials:list'),
  saveCredential: (input) => ipcRenderer.invoke('credentials:save', input),
  removeCredential: (id: string) => ipcRenderer.invoke('credentials:remove', id),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  copyToClipboard: (text: string) => ipcRenderer.invoke('clipboard:write', text),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  getToolStatus: (checkLatest: boolean) => ipcRenderer.invoke('tools:status', checkLatest),
  updateTool: (id) => ipcRenderer.invoke('tools:update', id),
  onToolUpdates: (cb) => subscribe<ToolStatus[]>('tools:updates', cb),
  openUpdate: (url: string) => ipcRenderer.invoke('updates:open', url),
  startSiteGrab: (options) => ipcRenderer.invoke('siteGrabber:start', options),
  listSiteGrabs: () => ipcRenderer.invoke('siteGrabber:list'),
  runSiteGrab: (id: string) => ipcRenderer.invoke('siteGrabber:run', id),
  removeSiteGrab: (id: string) => ipcRenderer.invoke('siteGrabber:remove', id),

  /* icons */
  fileIcon: (extension: string) => ipcRenderer.invoke('icons:file', extension),
  siteIcon: (url: string) => ipcRenderer.invoke('icons:site', url),
  thumbnail: (url: string) => ipcRenderer.invoke('icons:thumbnail', url),
  listBrowsers: () => ipcRenderer.invoke('cookies:browsers'),
  checkCookies: (browser: string) => ipcRenderer.invoke('cookies:check', browser),
  onCookieCheckProgress: (cb) => subscribe<CookieCheckProgress>('cookies:progress', cb),
  analyzeConnection: () => ipcRenderer.invoke('connection:analyze'),
  onConnectionAnalysisProgress: (cb) => subscribe<ConnectionAnalysisProgress>('connection:progress', cb),

  /* window */
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
  close: () => ipcRenderer.invoke('window:close'),
  minimizeSelf: () => ipcRenderer.invoke('window:minimizeSelf'),
  closeSelf: () => ipcRenderer.invoke('window:closeSelf'),
  onMaximizeChange: (cb) => subscribe<boolean>('window:maximized', cb),
  onToast: (cb) => subscribe<Toast>('toast', cb),
  onDownloadComplete: (cb) => subscribe<null>('download:complete', cb)
}

contextBridge.exposeInMainWorld('api', api)
