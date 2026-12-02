/**
 * The contract between the main process and the renderer.
 * Everything crossing the contextBridge is described here.
 *
 * Changing an IPC channel means touching three files in lockstep:
 * this file, `main/ipc.ts`, and `preload/index.ts`.
 */

/* ------------------------------------------------------------------ */
/* Bootstrap / splash                                                  */
/* ------------------------------------------------------------------ */

export type BootstrapStepId = 'appdata' | 'settings' | 'restore' | 'bridge' | 'integration'

export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

export interface BootstrapStep {
  id: BootstrapStepId
  label: string
  status: StepStatus
  /** 0-100 while measurable, null when the work has no meaningful progress */
  percent: number | null
  /** Short human line under the step */
  detail: string | null
}

export interface BootstrapState {
  steps: BootstrapStep[]
  /** Overall 0-100 across all steps */
  overall: number
  done: boolean
  error: { step: BootstrapStepId; message: string; canContinue: boolean } | null
}

/* ------------------------------------------------------------------ */
/* Downloads                                                           */
/* ------------------------------------------------------------------ */

export type TaskStatus =
  | 'queued'
  | 'probing'
  | 'downloading'
  | 'processing'
  | 'scanning'
  | 'paused'
  | 'done'
  | 'error'
  /** Terminal-but-recoverable: the file vanished from disk after completion. */
  | 'missing'

/** What the engine is downloading. HLS is a pre-split segment list plus a mux. */
export type TaskKind = 'file' | 'hls' | 'dash' | 'torrent'

/**
 * One byte range owned by exactly one connection. Segments never overlap, which
 * is why the writers need no locking.
 */
export interface Segment {
  /** First byte of the range, absolute within the file. */
  start: number
  /** Last byte, inclusive. -1 when the total length is unknown. */
  end: number
  /** Next byte this segment will write; position - start is what it has done. */
  position: number
  /** True while a connection is actively pulling this range. */
  active: boolean
}

/** Headers captured from the browser so the server sees the same caller it did. */
export interface RequestHeaders {
  cookie?: string
  referer?: string
  userAgent?: string
  authorization?: string
  extra?: Record<string, string>
}

export interface SubtitleTrack {
  url: string
  label: string
  language: string | null
  format: 'vtt' | 'srt' | 'ttml'
}

/** One alternate audio rendition advertised by an adaptive stream. */
export interface MediaAudioTrack {
  url: string
  label: string
  language: string | null
  isDefault: boolean
}

export interface TorrentRuntimeFile {
  path: string
  size: number
  downloaded: number
  selected: boolean
}

export interface TorrentRuntimePeer {
  address: string
  client: string
  type: string
  downloadSpeed: number
  uploadSpeed: number
}

export interface TorrentRuntimeInfo {
  infoHash: string
  files: TorrentRuntimeFile[]
  peers: TorrentRuntimePeer[]
  trackers: string[]
  sources: string[]
  uploaded: number
  ratio: number
}

export interface DownloadTask {
  id: string
  /** Browser handoff receipt retained to resolve retries after a restart. */
  handoffId?: string
  /** True if this task is currently being briefly downloaded by Cat Mode. */
  isCatMode?: boolean
  /** Timestamp of when this task was last pinged by Cat Mode. */
  lastCatPingAt?: number
  expectedChecksum?: string
  postProcess?: 'none' | 'mp4' | 'mp3'
  selectedFiles?: string[]
  /** Metadata learned before start, used for selection and representative icon. */
  torrentFiles?: TorrentFile[]
  /** Live BitTorrent diagnostics for the details tabs. */
  torrentInfo?: TorrentRuntimeInfo
  /** What the user or the browser handed us. */
  url: string
  /** Page/origin the download was discovered on, used for its persisted favicon. */
  sourceUrl?: string
  /** Poster found while inspecting the source page, when available. */
  thumbnailUrl?: string | null
  /** Shared identity for files selected from one inspected web page. */
  groupId?: string
  groupName?: string
  /** Safe child folder appended to the chosen/category destination. */
  groupFolder?: string
  /** The separate audio stream URL to fetch and mux, if any. */
  audioUrl?: string | null
  /** Alternate HLS audio renditions to keep as separate tracks in the output. */
  audioTracks?: MediaAudioTrack[]
  /**
   * Stable source identity for expiring signed streams (currently YouTube).
   *
   * `height` is the rung the user actually chose. The itags beside it are the
   * *page's* names for it, and yt-dlp - a different YouTube client - does not
   * always list the same ones, so the rung is what a refresh falls back to when
   * an itag has no counterpart in yt-dlp's ladder.
   */
  youtube?: {
    pageUrl: string
    videoFormatId: string
    audioFormatId?: string | null
    height?: number | null
    role?: 'video' | 'audio'
  }
  /** Where the redirects actually landed; this is what the workers request. */
  finalUrl: string
  filename: string
  /**
   * True when the user named the file themselves (Save As). The probe then
   * leaves it alone instead of replacing it with Content-Disposition's idea.
   */
  filenameLocked: boolean
  /** Absolute directory the finished file lands in. */
  dir: string
  /** Caller chose this directory; probing must not refile it by category. */
  dirLocked?: boolean
  categoryId: string | null
  queueId: string | null
  queueRetryCount: number
  nextQueueAttemptAt: number | null
  /**
   * The user stopped this one by hand, so a running queue must leave it alone.
   * Without it the scheduler treated every `paused` task as "waiting its turn"
   * and started it again within the half-minute.
   */
  manualPause: boolean
  kind: TaskKind
  /** Total bytes, or null when the server would not say. */
  size: number | null
  /**
   * What the page that offered this file said it weighs, before the probe has
   * confirmed anything.
   *
   * Purely for display, and never used by the engine: preallocation, ranges and
   * resume all read `size`, which stays null until the server itself answers.
   * A batch of forty-nine files would otherwise report a total that climbs as
   * each member is probed, and a percentage computed against it that swings
   * wildly - the album that says 388 MB up front reads 41 MB and "30%" a second
   * after it starts.
   */
  expectedSize?: number
  received: number
  status: TaskStatus
  /** A completed media transfer still awaiting captions or a security scan. */
  finalizationStage?: 'processing' | 'scanning' | null
  /** True once a 206 has actually been seen - not merely Accept-Ranges. */
  resumable: boolean
  /** Sticky compatibility mode for servers that advertise ranges then ignore them. */
  singleConnectionFallback: boolean
  segments: Segment[]
  /** Connection budget for this task. */
  connections: number
  /** Smoothed bytes/sec over the recent window. */
  speed: number
  /** Seconds remaining, or null when unknowable. */
  eta: number | null
  error: string | null
  /**
   * A short line about what is happening right now when the status alone does
   * not say it - "Fetching ffmpeg", "Muxing". Null the rest of the time.
   */
  detail: string | null
  createdAt: number
  startedAt: number | null
  completedAt: number | null
  etag: string | null
  lastModified: string | null
  headers: RequestHeaders
  /** External caption files captured from the page and saved beside the media. */
  subtitles?: SubtitleTrack[]
  /** Task-owned sidecar names, indexed by subtitle track for crash-safe retry. */
  subtitleFiles?: Array<string | null>
  /** SHA-256 of each completed sidecar, committed with its reserved name. */
  subtitleDigests?: Array<string | null>
  mimeType: string | null
  description: string
}

/**
 * The 4 Hz batched update. Only the fields that actually move *and* are drawn
 * by the list.
 *
 * `segments` and `torrentInfo` are deliberately absent. Both used to ride this
 * feed, and both are read by exactly one surface - the details dialog. A
 * 3,000-file torrent with 120 peers meant roughly a megabyte of object graph
 * allocated, structured-cloned and shipped to the main window *and* every open
 * progress window, four times a second, for data nothing on screen was looking
 * at. Worse, it landed on the same event loop that drains the sockets, so the
 * cost was paid in download throughput as well as in frames.
 *
 * They are fetched on demand instead - see `taskDetail`.
 */
export interface TaskProgress {
  id: string
  received: number
  size: number | null
  speed: number
  eta: number | null
  status: TaskStatus
  error: string | null
  detail: string | null
}

/**
 * The heavy per-task diagnostics, pulled only while something is showing them.
 *
 * Returned by `taskDetail(id)`, which the details dialog polls once a second
 * while it is open and nothing else ever calls.
 */
export interface TaskLiveDetail {
  id: string
  segments: Segment[]
  torrentInfo?: TorrentRuntimeInfo
}

/** What Add URL and the browser handoff both submit. */
export interface NewDownload {
  url: string
  sourceUrl?: string
  thumbnailUrl?: string | null
  groupId?: string
  groupName?: string
  groupFolder?: string
  audioUrl?: string | null
  audioTracks?: MediaAudioTrack[]
  /** Stable YouTube format identity used to refresh expiring signed URLs. */
  youtube?: { pageUrl: string; videoFormatId: string; audioFormatId?: string | null; height?: number | null; role?: 'video' | 'audio' }
  filename?: string
  dir?: string
  categoryId?: string | null
  queueId?: string | null
  headers?: RequestHeaders
  subtitles?: SubtitleTrack[]
  description?: string
  expectedChecksum?: string
  postProcess?: 'none' | 'mp4' | 'mp3'
  selectedFiles?: string[]
  torrentFiles?: TorrentFile[]
  kind?: TaskKind
  /** Size the source advertised, shown until the probe confirms the real one. */
  expectedSize?: number | null
  /** When false the task is created paused instead of starting immediately. */
  autoStart?: boolean
  /** Creates the task without opening the separate floating progress window. */
  suppressProgressWindow?: boolean
}

/**
 * A download the browser handed over that is waiting for the user to confirm.
 *
 * IDM's behaviour: clicking a link in the browser opens a window showing what
 * the file is and where it is about to go, rather than silently starting it.
 */
export interface HandoffRequest {
  id: string
  /** Browser file requests expire with the extension's bounded pause window. */
  expiresAt?: number
  /**
   * `file` is an ordinary download the browser was about to start. `media` is a
   * stream someone pressed the button on, which has a quality ladder to choose
   * from before anything can start.
   */
  kind: 'file' | 'media'
  url: string
  /** The name the browser had picked, when it had one. */
  filename?: string
  /** Cookies, referer and user-agent captured from the browser. */
  headers: RequestHeaders
  /** What the browser thought the size was, before Draco probes for itself. */
  size: number | null
  mimeType: string | null
  /** The page the download came from, shown as context. */
  pageUrl?: string
  pageTitle?: string
  /** For `media`: the grabber candidate this window resolves qualities from. */
  mediaId?: string
}

export interface TorrentFile {
  path: string
  size: number
}

/** What a probe learned before any bytes were committed to disk. */
export interface ProbeResult {
  finalUrl: string
  filename: string
  size: number | null
  resumable: boolean
  etag: string | null
  lastModified: string | null
  mimeType: string | null
  statusCode: number
  torrentFiles?: TorrentFile[]
}

/* ------------------------------------------------------------------ */
/* Categories                                                          */
/* ------------------------------------------------------------------ */

export interface Category {
  id: string
  name: string
  /** Lowercase, no leading dot. Matched against the filename extension. */
  extensions: string[]
  hosts: string[]
  /** Subfolder under the download root, already Windows-safe. */
  folder: string
  /** Built-ins can be edited but not deleted, mirroring IDM. */
  builtin: boolean
}

/* ------------------------------------------------------------------ */
/* Queues and the scheduler                                            */
/* ------------------------------------------------------------------ */

export type QueueMode = 'manual' | 'onetime' | 'periodic'

export type QueueCompletionAction = 'none' | 'run' | 'exit' | 'sleep' | 'hibernate' | 'shutdown'

export interface Queue {
  icon?: import('./queue-order').QueueIconName
  /** Marks the serial-by-default queue settings migration. */
  parallelismConfigured?: boolean
  id: string
  name: string
  /** Ordered - the queue runs its tasks top to bottom. */
  taskIds: string[]
  mode: QueueMode
  /** "HH:MM" local time, or null when the mode does not use it. */
  startTime: string | null
  stopTime: string | null
  /** 0 = Sunday. Only meaningful for periodic queues. */
  days: number[]
  maxConcurrent: number
  /**
   * This queue's own speed cap in bytes/sec, or null.
   *
   * Shared by every task in the queue, and spent through the app-wide limiter -
   * so it can only ever be narrower than the global limit, never a way around
   * one.
   */
  speedLimit: number | null
  /** Additional attempts after the engine has exhausted its own request retries. */
  retryLimit: number
  retryDelaySeconds: number
  onComplete: QueueCompletionAction
  completionProgram: string | null
  completionArgs: string[]
  /** True while the scheduler (or the user) has this queue running. */
  running: boolean
  /** One-time schedules latch after they have drained so they cannot rerun every day. */
  oneTimeCompleted: boolean
  lastResult: 'idle' | 'completed' | 'completed-with-errors'
}

/** A pending shutdown/sleep the user can still call off. */
export interface PendingAction {
  action: QueueCompletionAction
  queueId: string
  /** Epoch ms at which it fires. */
  firesAt: number
}

/* ------------------------------------------------------------------ */
/* Duplicates                                                          */
/* ------------------------------------------------------------------ */

/** An existing download that a new one would repeat. */
export interface DuplicateMatch {
  taskId: string
  /** Matched on the address, or on the file it would land on. */
  reason: 'url' | 'destination'
  status: TaskStatus
  filename: string
  dir: string
  completedAt: number | null
}

/* ------------------------------------------------------------------ */
/* Playlists                                                           */
/* ------------------------------------------------------------------ */

/** One video in a listing, before anything about it has been resolved. */
export interface PlaylistEntryInfo {
  url: string
  title: string
  /** Seconds, when the flat listing knew - a live item often has none. */
  duration: number | null
  /**
   * Poster image, or null when the listing gave none and the URL named no
   * video. Optional so a listing saved by an older build still parses.
   */
  thumbnailUrl?: string | null
}

export interface PlaylistListing {
  title: string
  entries: PlaylistEntryInfo[]
  /** The source had more entries than Draco will take in one go. */
  truncated: boolean
  /**
   * The single video the same link could have meant, when it named one.
   * Offered rather than guessed at: a watch URL carrying `list=` is both.
   */
  singleVideoUrl: string | null
}

/**
 * How far a background playlist expansion has got.
 *
 * Each entry is a separate yt-dlp lookup, so a long listing takes minutes even
 * three at a time. Without this the only sign of life was rows appearing, and
 * the only sign of completion was a toast at the very end.
 */
export interface PlaylistProgress {
  groupId: string
  groupName: string
  /** Entries resolved so far, successfully or not. */
  done: number
  /** Entries in the listing, or 0 once the expansion is over. */
  total: number
  failed: number
}

/* ------------------------------------------------------------------ */
/* Cookie check                                                        */
/* ------------------------------------------------------------------ */

/**
 * Trying a browser's cookies and saying what happened.
 *
 * "Borrow cookies from" was a dropdown with no feedback: whether the choice
 * worked only showed up later, as a download failing with a message about PO
 * tokens. These two shapes are what turns it into something answerable.
 */
/** One browser the cookie picker can offer, as main found it on this machine. */
export interface InstalledBrowser {
  id: 'chrome' | 'edge' | 'brave' | 'firefox' | 'chromium' | 'opera' | 'vivaldi'
  label: string
  /** False when no executable was found; the button is still offered, greyed. */
  installed: boolean
  /** The browser's own icon as a data URL, or null when it could not be read. */
  icon: string | null
}

export type CookieCheckStage =
  | 'starting'
  | 'cookies'
  | 'contacting'
  | 'player'
  | 'formats'
  | 'done'

export interface CookieCheckProgress {
  stage: CookieCheckStage
  /** 0-100, and never decreasing within one run. */
  percent: number
  message: string
}

export interface CookieCheckResult {
  browser: string
  /** True when either the browser session or the public fallback gets a full ladder. */
  ok: boolean
  /** The browser session was limited, but the public lookup offered better formats. */
  usedPublicFallback: boolean
  /** Cookies yt-dlp managed to read, or null when it never said. */
  cookiesRead: number | null
  /**
   * True when YouTube handed back a cut-down player rather than the real one.
   * This can occur with valid signed-in cookies too; it does not establish
   * whether the user is signed in.
   */
  downgraded: boolean
  /** The best rung the test video could actually be downloaded at. */
  bestQuality: string | null
  /** Every rung on offer, highest first. */
  offered: string[]
  /** One sentence on what is wrong, or null when nothing is. */
  cause: string | null
  /** One sentence on what to do, or null when there is nothing to do. */
  fix: string | null
}

/* ------------------------------------------------------------------ */
/* Connection auto-detect                                              */
/* ------------------------------------------------------------------ */

export type ConnectionAnalysisStage = 'latency' | 'single' | 'multi' | 'done'

export type ConnectionProfile = 'slow' | 'medium' | 'fast' | 'ultra'

export interface ConnectionAnalysisProgress {
  stage: ConnectionAnalysisStage
  percent: number
}

export interface ConnectionAnalysisResult {
  profile: ConnectionProfile
  latencyMs: number
  singleSpeedBps: number
  multiSpeedBps: number
  effectiveSpeedBps: number
  maxConcurrentTasks: number
  maxConnectionsPerTask: number
  adaptiveConnectionCeiling: number | null
  minSplitSize: number
  retryLimit: number
  timeoutMs: number
}

/* ------------------------------------------------------------------ */
/* Site credentials                                                    */
/* ------------------------------------------------------------------ */

/**
 * A saved site password, as the renderer is allowed to see it.
 *
 * The password itself is deliberately absent from this shape: it is sealed by
 * `safeStorage` in main and decrypted only for the request that needs it, so
 * there is no channel over which it could reach a window.
 */
export interface SiteCredential {
  id: string
  /** Lowercased hostname the entry is matched against. */
  host: string
  /** The protected area the server named, or '' for anything on the host. */
  realm: string
  username: string
  createdAt: number
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

export type SortDirection = 'asc' | 'desc'

export type ColumnId =
  | 'name'
  | 'size'
  | 'progress'
  | 'status'
  | 'eta'
  | 'speed'
  | 'queue'
  | 'added'
  | 'description'

export interface ColumnPref {
  id: ColumnId
  width: number
  visible: boolean
}

export interface Settings {
  language: 'system' | 'en' | 'tr'
  theme: 'system' | 'dark' | 'light'
  /** Root for downloads; categories add a subfolder under it. */
  downloadDir: string
  /** Prevent downloading if free space is less than the file size. */
  checkDiskSpace: boolean
  completionSound: boolean
  /** Show a floating desktop dropzone widget. */
  showDropzone: boolean
  /** 🐱 Keeps waiting downloads alive by occasionally downloading tiny chunks. */
  catMode: boolean
  /** How many tasks run at once. */
  maxConcurrentTasks: number
  /** Double the wait time on each network retry. */
  exponentialBackoff: boolean
  /** Connection budget per task - IDM's "max connections". */
  maxConnectionsPerTask: number
  /**
   * How far the adaptive ramp may climb when the extra connections keep
   * earning their keep, or null to stop at `maxConnectionsPerTask`. It is only
   * ever reached on a server that measurably rewards them; a per-host rule
   * still overrides it.
   */
  adaptiveConnectionCeiling: number | null
  /** A segment is only split when its remaining bytes exceed this. */
  minSplitSize: number
  /** Global cap in bytes/sec, or null for unlimited. */
  speedLimit: number | null
  /**
   * Keep a finished torrent connected to its swarm.
   *
   * On by default. A client that leaves the moment its own download finishes
   * is one every peer in that swarm just subsidised, and it is what gets an
   * account banned from a private tracker.
   */
  seedTorrents: boolean
  /** Stop seeding once uploaded/downloaded reaches this, or null to ignore ratio. */
  seedRatioLimit: number | null
  /** Stop seeding after this many minutes, or null to ignore the clock. */
  seedTimeMinutes: number | null
  /**
   * Upload cap in bytes/sec, or null for unlimited. Deliberately separate from
   * `speedLimit`: making giving back cost the same budget as getting is how a
   * seeding setting ends up switched off.
   */
  uploadLimit: number | null
  /**
   * A cap that replaces `speedLimit` between two times of day, or null.
   *
   * The reason to throttle at all is usually "while I am using this computer",
   * and a setting that has to be flipped twice a day is one that stops being
   * flipped.
   */
  scheduledLimit: { startTime: string; stopTime: string; bytesPerSecond: number } | null
  /** HTTP(S) proxy URL. Authentication may be embedded in the URL. */
  proxyUrl: string | null
  /**
   * Browser whose cookies yt-dlp may borrow when resolving a page, or 'none'.
   *
   * This is what makes a members-only, age-gated or otherwise signed-in video
   * resolvable at all: the extension can only capture cookies at the moment of
   * a click, and a page Draco is asked to inspect has no such moment.
   */
  cookiesFromBrowser: 'none' | 'chrome' | 'edge' | 'brave' | 'firefox' | 'chromium' | 'opera' | 'vivaldi'
  /** Per-origin connection exceptions, matched by hostname and subdomains. */
  hostConnectionLimits: Array<{ host: string; connections: number }>
  /** Rolling transfer allowance, or null for no quota. */
  quotaBytes: number | null
  /** Length of the quota window in minutes. */
  quotaWindowMinutes: number
  antivirusProgram: string | null
  antivirusArgs: string[]
  antivirusTimeoutSeconds: number
  updateFeedUrl: string | null
  autoCheckUpdates: boolean
  /** Per-segment attempts before the task is failed. */
  retryLimit: number
  /** Socket/headers timeout in ms. */
  timeoutMs: number
  /** Categories are stored separately; this only names the fallback. */
  defaultCategoryId: string | null
  /** Ask before deleting tasks that have partial data on disk. */
  confirmDelete: boolean
  closeToTray: boolean
  startMinimized: boolean
  /** Master switch for the browser extension handoff. */
  takeoverEnabled: boolean
  /**
   * Show the Save As window when the browser hands a download over, instead of
   * starting it immediately. This is what IDM does, and it is the only chance
   * to redirect or rename a download before it begins.
   */
  confirmHandoff: boolean
  /** Downloads smaller than this are left to the browser. */
  takeoverMinSize: number
  /** Lowercase extensions Draco claims. Empty means every download. */
  takeoverExtensions: string[]
  /** Hosts the extension must never take over (banking, intranet, ...). */
  takeoverExcludeHosts: string[]
  /** Watch the clipboard for URLs while running. */
  watchClipboard: boolean
  /**
   * Register Draco as the Windows handler for `.torrent` files and magnet
   * links, so double-clicking one opens it here.
   */
  associateTorrents: boolean
  /**
   * Keep the installed copy's `resourcesin` (draco.cmd) on the user PATH, so
   * `draco <url>` works in any new terminal. Off by default: editing someone's
   * PATH is not something to do without being asked.
   */
  cliOnPath: boolean
  /**
   * Open a progress window of its own for each download the user starts, the
   * way IDM does. Off leaves the main list as the only place a download shows.
   */
  showProgressWindow: boolean
  accent: string
  columns: ColumnPref[]
  sortColumn: ColumnId
  sortDirection: SortDirection
  /** Persisted sidebar selection, e.g. all, cat:<id>, queue:<id>. */
  sidebarSelection: string
}

/* ------------------------------------------------------------------ */
/* Media grabber                                                       */
/* ------------------------------------------------------------------ */

/** A stream the extension spotted on a page. */
export interface MediaCandidate {
  id: string
  pageUrl: string
  pageTitle: string
  mediaUrl: string
  /** Other HLS playlists observed in the same tab, used to find split audio. */
  relatedMediaUrls?: string[]
  type: 'hls' | 'dash' | 'file'
  /** Intrinsic dimensions reported by the playing video element. */
  width?: number | null
  height?: number | null
  /** Filled in once the playlist has been parsed. */
  variants: MediaVariant[]
  headers: RequestHeaders
  subtitles: SubtitleTrack[]
  discoveredAt: number
}

/**
 * One YouTube format as the page's own player response describes it.
 *
 * The optional URL is the already-playing Googlevideo resource. It is accepted
 * only after strict CDN/path/itag validation, allowing the final Download click
 * to start transferring without another extractor round trip.
 */
export interface PageFormat {
  itag: number
  mimeType: string | null
  bitrate: number | null
  width: number | null
  height: number | null
  fps: number | null
  contentLength: number | null
  url?: string | null
}

export interface MediaVariant {
  filename?: string
  thumbnailUrl?: string
  /** Video/audio duration in seconds, when known (e.g. YouTube channel entries). */
  duration?: number | null
  /**
   * The variant playlist URL, or the media URL itself for progressive files.
   *
   * Empty only when the page did not expose a validated direct resource.
   */
  url: string
  /** The separate audio stream URL, if the stream is demuxed. */
  audioUrl?: string | null
  /** All alternate audio renditions in this variant's HLS audio group. */
  audioTracks?: MediaAudioTrack[]
  /** e.g. "1080p" */
  label: string
  height: number | null
  bandwidth: number | null
  codecs: string | null
  /** Estimated bytes, when the playlist gives enough to guess. */
  estimatedSize: number | null
  /**
   * Extension the finished file will carry - "mp4", "webm", "mkv".
   *
   * What a person picking a quality wants to know is what they will end up
   * with; a bitrate is a number they cannot act on. It is also the container
   * the mux must actually produce, so the two cannot drift apart.
   */
  container?: string | null
  /** Stable YouTube format identity, used to refresh expiring signed media URLs. */
  youtube?: { videoFormatId: string; audioFormatId?: string | null; role?: 'video' | 'audio' }
  /**
   * Whether the multi-file picker ticks this row when it opens. Left unset by
   * resolvers that offer alternatives rather than duplicates, in which case
   * everything found is selected as before; a resolver that returns the same
   * track once per published format sets it so accepting the default downloads
   * each track once rather than once per format.
   */
  defaultSelected?: boolean
}

/** Status of the background yt-dlp lookup that resolves a YouTube video's direct links. */
export type YouTubePrimeState =
  | { state: 'idle' }
  | { state: 'pending'; startedAt: number }
  | { state: 'ready'; tookMs: number }
  | { state: 'failed'; tookMs: number; error: string }

export interface YouTubeResolution {
  profileFolder?: string
  warning?: string
  id: string
  title: string
  variants: MediaVariant[]
  thumbnailUrl?: string | null
  /** Who published it, when the extractor said; feeds CLI output templates. */
  uploader?: string | null
  /** YYYYMMDD, as yt-dlp reports it. */
  uploadDate?: string | null
}

export interface InstagramProfilePreview {
  username: string
  displayName: string
  avatarUrl: string | null
  url: string
  platform?: 'instagram' | 'x' | 'youtube'
  /** For YouTube watch+list URLs: the single video link if the user only wants that one. */
  singleVideoUrl?: string | null
}

export type ProfilePreview = InstagramProfilePreview

export interface InstagramFetchProgress {
  sessionId: string
  status: 'fetching' | 'done' | 'stopped' | 'error'
  /** Distinct posts or videos fetched so far. */
  postCount: number
  /** Total downloadable files discovered so far (carousels can have multiple files per post). */
  itemCount: number
  /** Active post/video limit, or null for unlimited. */
  limit: number | null
  /** Newly discovered variants since the previous progress event. */
  added: MediaVariant[]
  /** Updated profile metadata if refined during fetch. */
  profile?: ProfilePreview
  warning?: string
  error?: string
}

export type ProfileFetchProgress = InstagramFetchProgress

export interface ClipboardItem {
  id: string
  url: string
  kind: 'file' | 'torrent' | 'youtube' | 'media' | 'playlist' | 'instagram-profile'
  status: 'fetching' | 'ready' | 'error'
  createdAt: number
  updatedAt: number
  filename: string | null
  size: number | null
  mimeType: string | null
  error: string | null
  probe?: ProbeResult
  youtube?: YouTubeResolution
  media?: YouTubeResolution
  instagramProfile?: InstagramProfilePreview
  /**
   * What a playlist or channel link turned out to contain. Kept instead of a
   * `youtube` resolution, which cannot describe one: resolving a listing as a
   * single video is exactly the failure this row type exists to avoid.
   */
  playlist?: { title: string; count: number }
}

/* ------------------------------------------------------------------ */
/* Browser integration status                                          */
/* ------------------------------------------------------------------ */

export interface IntegrationStatus {
  /** Absolute path the user points "Load unpacked" at. */
  extensionPath: string
  firefoxExtensionPath: string
  /** The pinned ID derived from the extension key, or null if not generated. */
  extensionId: string | null
  /** Which browsers have the native-messaging registry key pointing at us. */
  registered: { chrome: boolean; edge: boolean; brave: boolean; opera: boolean; vivaldi: boolean; firefox: boolean }
  /** Whether Windows currently opens `.torrent` files and magnet links here. */
  shellHandlers: { torrentFiles: boolean; magnetLinks: boolean }
  /** The `draco` command: where it lives, and whether PATH reaches it. */
  cliPath: { dir: string | null; unavailableReason: string | null; onPath: boolean }
  /** True while the named-pipe server is accepting host connections. */
  bridgeListening: boolean
  /** Epoch ms of the last message received from the extension, if any. */
  lastHandoffAt: number | null
}

export interface UpdateInfo {
  currentVersion: string
  latestVersion: string
  available: boolean
  downloadUrl: string | null
  notes: string | null
}

/** The external binaries Draco fetches on demand rather than shipping. */
export type ToolId = 'ffmpeg' | 'yt-dlp'

export interface ToolStatus {
  id: ToolId
  name: string
  /** One line on what breaks without it, for the panel that offers the update. */
  purpose: string
  /** Where the copy in use lives, or null when there is not one yet. */
  path: string | null
  /** True only for the copy under %APPDATA%/Draco/bin - the one Draco may replace. */
  managed: boolean
  installedVersion: string | null
  latestVersion: string | null
  updateAvailable: boolean
  error: string | null
}

export interface SiteGrabOptions {
  startUrl: string
  maxDepth: number
  maxPages: number
  includeAssets: boolean
  stayOnHost: boolean
  respectRobots: boolean
  autoStart: boolean
  scheduleHours?: number | null
}

export interface SiteGrabResult {
  discovered: number
  added: number
  rootDir: string
  projectId: string
}

export interface SiteGrabProject {
  id: string
  name: string
  options: SiteGrabOptions
  rootDir: string
  knownUrls: string[]
  createdAt: number
  lastRunAt: number | null
  lastError: string | null
}

/* ------------------------------------------------------------------ */
/* Renderer API                                                        */
/* ------------------------------------------------------------------ */

export type ToastKind = 'info' | 'success' | 'error'

export interface Toast {
  id: string
  kind: ToastKind
  message: string
}

/** Fields a renderer may patch on a task. `groupId: null` clears membership. */
export type TaskPatch = Omit<Partial<DownloadTask>, 'groupId' | 'groupName'> & {
  groupId?: string | null
  groupName?: string | null
}

export interface RendererApi {
  /* bootstrap */
  onBootstrap(cb: (state: BootstrapState) => void): () => void
  bootstrapRetry(): Promise<void>
  bootstrapContinue(): Promise<void>

  /* tasks */
  listTasks(): Promise<DownloadTask[]>
  /** One task, for the windows that show a single download rather than the list. */
  getTask(id: string): Promise<DownloadTask | null>
  /**
   * Per-connection and per-peer diagnostics for one task. Kept off the progress
   * feed on purpose - see `TaskProgress` - so only a dialog that is actually
   * drawing them pays for them.
   */
  taskDetail(id: string): Promise<TaskLiveDetail | null>
  addDownload(input: NewDownload): Promise<DownloadTask>
  /** Adds many URLs as one IPC round-trip and opens at most one progress
   * window, instead of the caller firing N `addDownload`s that each open one. */
  addDownloads(inputs: NewDownload[]): Promise<DownloadTask[]>
  probe(url: string, headers?: RequestHeaders): Promise<ProbeResult>
  resolveYouTube(url: string): Promise<YouTubeResolution>
  /**
   * What a playlist or channel link stands for, listed without resolving any
   * of the videos in it - one lookup, however long the listing.
   */
  resolvePlaylist(url: string): Promise<PlaylistListing>
  /** Stops an expansion that is still resolving its entries. */
  cancelPlaylist(groupId: string): Promise<boolean>
  /** Progress of the background expansion. `total: 0` means it is over. */
  onPlaylistProgress(cb: (progress: PlaylistProgress) => void): () => void
  /**
   * Adds a listing as downloads. Resolves as soon as the work is accepted:
   * entries are resolved one at a time in the background, and rows appear as
   * they go.
   */
  addPlaylist(input: {
    entries: PlaylistEntryInfo[]
    title: string
    /** The rung to aim for, or null for the best each video offers. */
    height: number | null
    audioOnly: boolean
    queueId: string | null
    dir?: string
  }): Promise<{ accepted: number; groupId: string }>
  resolveMediaPage(url: string, headers?: RequestHeaders): Promise<YouTubeResolution>
  startProfileStream(url: string, limit: number | null): Promise<{ sessionId: string; profile: ProfilePreview }>
  stopProfileStream(sessionId: string): Promise<void>
  onProfileProgress(cb: (progress: ProfileFetchProgress) => void): () => void
  listClipboardItems(): Promise<ClipboardItem[]>
  retryClipboardItem(id: string): Promise<void>
  removeClipboardItem(id: string): Promise<void>
  onClipboardItemsChanged(cb: (items: ClipboardItem[]) => void): () => void
  startTasks(ids: string[]): Promise<void>
  pauseTasks(ids: string[]): Promise<void>
  pauseAll(): Promise<void>
  removeTasks(ids: string[], deleteFiles: boolean): Promise<void>
  removeCompleted(): Promise<void>
  /**
   * An existing download this one would repeat, or null. Advisory: nothing is
   * refused on the strength of it.
   */
  findDuplicate(input: {
    url: string
    pageUrl?: string | null
    filename?: string
    dir?: string
  }): Promise<DuplicateMatch | null>
  /**
   * Writes the given downloads - or all of them - to a file the user picks.
   * `.txt` produces a plain URL list, anything else Draco's own format.
   * Resolves with how many were written, or 0 if the dialog was cancelled.
   */
  exportDownloads(ids: string[] | null): Promise<number>
  /** Reads either format back, adding rows without starting them. */
  importDownloads(): Promise<number>
  updateTask(id: string, patch: TaskPatch): Promise<DownloadTask | null>
  /** Moves tasks into a queue, or out of every queue with null, in one step. Resolves with how many moved. */
  setTaskQueue(ids: string[], queueId: string | null): Promise<number>
  redownload(id: string): Promise<void>
  /** Both resolve false when the file is gone, having marked the task missing. */
  openFile(id: string): Promise<boolean>
  revealFile(id: string): Promise<boolean>
  openTorrentItem(id: string, path: string): Promise<boolean>
  /** Launches the user's external video player (VLC, mpv, MPC-HC, etc.) streaming the live download. */
  watchExternal(id: string, torrentFilePath?: string): Promise<boolean>
  /** Stops seeding these tasks; resolves true when any of them was. */
  stopSeeding(ids: string[]): Promise<boolean>
  /** The ids currently seeding, so the list can mark them. */
  listSeeding(): Promise<string[]>
  /**
   * Chooses which files inside a torrent are wanted. Resolves false when the
   * task is not a torrent, or when the selection would be empty - "none" is
   * what Remove is for.
   */
  setTorrentFiles(id: string, paths: string[]): Promise<boolean>
  /**
   * The on-disk path of a file dropped onto a window, or '' when Chromium
   * will not name it. Only the preload can answer this.
   */
  pathForDroppedFile(file: File): string
  /**
   * Opens dropped `.torrent` files the same way a double-clicked one is
   * opened. Resolves with how many of the paths were torrents.
   */
  openTorrentFiles(paths: string[]): Promise<number>
  /**
   * Hands the finished files of these tasks to the OS drag the caller is in,
   * so they can be dropped on another application. Ids that are unfinished or
   * whose file is gone are skipped; main resolves every path itself.
   */
  startFileDrag(ids: string[]): void
  revealTorrentItem(id: string, path: string): Promise<boolean>
  onTasksChanged(cb: (tasks: DownloadTask[]) => void): () => void
  onProgress(cb: (updates: TaskProgress[]) => void): () => void

  /* the confirm window */
  /** Which request this window is for; read from its own query string. */
  getHandoff(id: string): Promise<HandoffRequest | null>
  acceptHandoff(id: string, input: NewDownload): Promise<void>
  /** For a media handoff: the quality ladder, fetched on demand. */
  resolveHandoffMedia(id: string): Promise<MediaCandidate>
  acceptHandoffMedia(id: string, opts: { variantUrl: string; filename: string; dir?: string; categoryId?: string; queueId?: string; audioUrl?: string | null; audioTracks?: MediaAudioTrack[]; youtube?: { videoFormatId: string; audioFormatId?: string | null; role?: 'video' | 'audio' } }): Promise<void>
  /** Whether yt-dlp's background priming for this YouTube video has finished. Safe to poll. */
  getYouTubePrimeStatus(pageUrl: string): Promise<YouTubePrimeState>
  /** Cancel: drops the request and closes the window. */
  dismissHandoff(id: string): Promise<void>

  /* categories */
  listCategories(): Promise<Category[]>
  saveCategories(categories: Category[]): Promise<Category[]>

  /* queues */
  listQueues(): Promise<Queue[]>
  saveQueue(queue: Queue): Promise<Queue>
  reorderQueue(id: string, taskIds: string[]): Promise<void>
  removeQueue(id: string): Promise<void>
  startQueue(id: string): Promise<void>
  stopQueue(id: string): Promise<void>
  onQueuesChanged(cb: (queues: Queue[]) => void): () => void
  onPendingAction(cb: (pending: PendingAction | null) => void): () => void
  cancelPendingAction(): Promise<void>

  /* settings + integration */
  getSettings(): Promise<Settings>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  chooseDirectory(current?: string): Promise<string | null>
  getIntegration(): Promise<IntegrationStatus>
  registerIntegration(): Promise<IntegrationStatus>

  /* torrents opened from outside the app */
  /**
   * Torrents and magnet links this launch was asked to open - by a double
   * click, a magnet link, or a second launch while Draco was already running.
   * Draining is what removes them, so a cold start that has no window yet
   * cannot lose the very thing it was started for.
   */
  takePendingOpens(): Promise<string[]>
  /** Nudge that `takePendingOpens` has something new in it. */
  onShellOpen(cb: () => void): () => void
  /** Picks a `.torrent` from disk and returns the magnet URI standing for it. */
  chooseTorrentFile(): Promise<string | null>
  /**
   * Saved site passwords. The password travels *in* on `saveCredential` and
   * never comes back out: `listCredentials` returns everything but the secret,
   * which is sealed by the OS and only ever decrypted for a request.
   */
  listCredentials(): Promise<SiteCredential[]>
  saveCredential(input: {
    host: string
    realm?: string
    username: string
    password: string
  }): Promise<SiteCredential>
  removeCredential(id: string): Promise<boolean>
  readClipboard(): Promise<string>
  copyToClipboard(text: string): Promise<void>
  checkForUpdates(): Promise<UpdateInfo>
  openUpdate(url: string): Promise<void>
  /** `checkLatest: false` reads the disk only; true also asks the publishers. */
  getToolStatus(checkLatest: boolean): Promise<ToolStatus[]>
  updateTool(id: ToolId): Promise<ToolStatus>
  /** Fired once per run when a fetched-on-demand binary has fallen behind. */
  onToolUpdates(cb: (tools: ToolStatus[]) => void): () => void
  startSiteGrab(options: SiteGrabOptions): Promise<SiteGrabResult>
  listSiteGrabs(): Promise<SiteGrabProject[]>
  runSiteGrab(id: string): Promise<SiteGrabResult>
  removeSiteGrab(id: string): Promise<void>

  /* icons */
  /**
   * The icon the shell associates with this file type, as a data URL, or null
   * when Windows had nothing to give. Cached in main, so calling it per row is
   * cheap after the first of each type.
   */
  fileIcon(extension: string): Promise<string | null>
  /** The favicon of the site a download came from, as a data URL. */
  siteIcon(url: string): Promise<string | null>
  /**
   * A video's poster image as a data URL, or null when it could not be had.
   *
   * Fetched in main rather than by the window: every renderer ships with
   * `img-src 'self' data:`, so a preview loaded straight from `i.ytimg.com`
   * would need that CSP widened for every resolver-supplied host.
   */
  thumbnail(url: string): Promise<string | null>

  /* cookies */
  /** The browsers on this machine, with their own icons, for the picker. */
  listBrowsers(): Promise<InstalledBrowser[]>
  /**
   * Tries a browser's cookies against YouTube and reports what came back.
   * Rejects if another check is already running - there is one progress bar.
   */
  checkCookies(browser: string): Promise<CookieCheckResult>
  /** Stage-by-stage progress of the running check. */
  onCookieCheckProgress(cb: (progress: CookieCheckProgress) => void): () => void

  /* connection auto-detect */
  analyzeConnection(): Promise<ConnectionAnalysisResult>
  onConnectionAnalysisProgress(cb: (progress: ConnectionAnalysisProgress) => void): () => void

  /* window */
  minimize(): Promise<void>
  toggleMaximize(): Promise<void>
  close(): Promise<void>
  /** Minimises whichever window asked, for the same reason as `closeSelf`. */
  minimizeSelf(): Promise<void>
  /** Closes whichever window asked - the per-download windows own no other. */
  closeSelf(): Promise<void>
  /** The frame is custom, so the restore glyph has to be told when to change. */
  onMaximizeChange(cb: (maximized: boolean) => void): () => void
  onToast(cb: (toast: Toast) => void): () => void
  onDownloadComplete(cb: () => void): () => void
}

declare global {
  interface Window {
    api: RendererApi
  }
}
