/**
 * Draco browser integration.
 *
 * Two jobs:
 *   1. Take downloads away from the browser and hand them to Draco, with the
 *      cookies, referrer and user-agent the browser would itself have sent.
 *   2. Watch network traffic for media streams and offer them to Draco's grabber.
 *
 * Talks to the app through a native-messaging host. `sendNativeMessage` is used
 * rather than a long-lived port on purpose: an MV3 service worker is killed
 * whenever it goes idle, and a persistent port would just be a way of fighting
 * that. A one-shot message also lets the host cold-start the app.
 */

const HOST = 'com.nihil.draco'

/** Cached copy of the app's takeover rules, refreshed opportunistically. */
let config = {
  enabled: true,
  minSize: 1024 * 1024,
  extensions: [],
  excludeHosts: []
}
let configFetchedAt = 0
const CONFIG_TTL_MS = 60_000

const PREFS_KEY = 'dracoPrefs'
const APP_STATUS_TTL_MS = 4_000
let prefs = { paused: false, excludedChannelIds: [], excludedVideoIds: [] }
let appStatus = { running: false, version: null, checkedAt: 0 }
/** Shares one native-host ping across concurrent tab and popup refreshes. */
let probePromise = null

function normalizePrefs(saved) {
  const source = saved || {}
  return {
    paused: source.paused === true,
    excludedChannelIds: Array.isArray(source.excludedChannelIds)
      ? [...new Set(source.excludedChannelIds.filter((id) => typeof id === 'string'))].slice(0, 1000)
      : [],
    excludedVideoIds: Array.isArray(source.excludedVideoIds)
      ? [...new Set(source.excludedVideoIds.filter((id) => typeof id === 'string'))].slice(0, 5000)
      : []
  }
}

const prefsReady = chrome.storage.local.get(PREFS_KEY).then((stored) => {
  prefs = normalizePrefs(stored[PREFS_KEY])
})

// Chromium's bubble is independent of pausing/cancelling individual downloads.
// Apply this before downloads arrive, and serialize updates so a slow request
// cannot hide the UI again after the user pauses integration. Firefox has no
// equivalent API; keep its download handling available without this feature.
let downloadUiUpdate = Promise.resolve()
function syncDownloadUi() {
  if (!chrome.downloads.setUiOptions) return Promise.resolve()
  downloadUiUpdate = downloadUiUpdate.then(async () => {
    await prefsReady
    await chrome.downloads.setUiOptions({
      enabled: prefs.paused || !config.enabled || !appStatus.running
    })
  }).catch((err) => console.warn('Draco could not update browser download UI:', err))
  return downloadUiUpdate
}

async function savePrefs(next) {
  await prefsReady
  prefs = next
  await chrome.storage.local.set({ [PREFS_KEY]: prefs })
  await syncDownloadUi()
  await refreshAllTabs()
}

async function probeApp(force = false) {
  if (!force && Date.now() - appStatus.checkedAt < APP_STATUS_TTL_MS) return appStatus
  if (probePromise) return probePromise

  probePromise = (async () => {
    try {
      const reply = await callHost({ type: 'ping' })
      const next = {
        running: reply?.ok === true,
        version: reply?.ok && typeof reply.version === 'string' ? reply.version : null,
        checkedAt: Date.now()
      }
      const changed = next.running !== appStatus.running || next.version !== appStatus.version
      appStatus = next
      await syncDownloadUi()
      if (changed) void refreshAllTabs()
      return appStatus
    } finally {
      probePromise = null
    }
  })()
  
  return probePromise
}

async function pageIdentity(tab) {
  if (!tab?.url) return { videoId: null, channelId: null }
  const urlVideoId = youtubeVideoId(tab.url)
  if (!urlVideoId || typeof tab.id !== 'number') return { videoId: null, channelId: null }

  let channelId = null
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: () => {
        try {
          const player = document.querySelector('#movie_player')
          const live = player && typeof player.getPlayerResponse === 'function'
            ? player.getPlayerResponse()
            : window.ytInitialPlayerResponse
          return live?.videoDetails?.channelId || null
        } catch {
          return null
        }
      }
    })
    channelId = typeof result?.result === 'string' ? result.result : null
  } catch {}

  return { videoId: `youtube:${urlVideoId}`, channelId: channelId ? `youtube:${channelId}` : null }
}

async function stateForTab(tab, forceProbe = false) {
  await prefsReady
  const [status, identity] = await Promise.all([probeApp(forceProbe), pageIdentity(tab)])
  const excludedVideo = Boolean(identity.videoId && prefs.excludedVideoIds.includes(identity.videoId))
  const excludedChannel = Boolean(identity.channelId && prefs.excludedChannelIds.includes(identity.channelId))
  const excluded = excludedVideo || excludedChannel
  return {
    running: status.running,
    version: status.version,
    paused: prefs.paused,
    active: status.running && !prefs.paused && !excluded,
    excluded,
    excludedVideo,
    excludedChannel,
    videoId: identity.videoId,
    channelId: identity.channelId
  }
}

/**
 * Pending indicator refreshes, keyed by tab.
 *
 * `tabs.onUpdated` fires several times for one navigation, and each refresh
 * reaches `pageIdentity`, which injects a script into the page. Coalescing the
 * burst into one update per tab makes that once per navigation instead.
 */
const indicatorTimers = new Map()
const INDICATOR_DEBOUNCE_MS = 250

function scheduleTabIndicator(tab) {
  if (typeof tab?.id !== 'number') return
  const tabId = tab.id
  clearTimeout(indicatorTimers.get(tabId))
  indicatorTimers.set(
    tabId,
    setTimeout(() => {
      indicatorTimers.delete(tabId)
      void setTabIndicator(tab)
    }, INDICATOR_DEBOUNCE_MS)
  )
}

async function setTabIndicator(tab) {
  if (typeof tab?.id !== 'number') return
  const state = await stateForTab(tab)
  const status = state.running && !state.paused ? 'active' : 'inactive'
  const iconState = state.excluded ? `${status}-excluded` : status
  const iconPath = Object.fromEntries(
    [16, 32, 48, 128].map((size) => [size, `status-icons/${iconState}-${size}.png`])
  )
  const title = state.excluded
    ? 'Draco — excluded on this page'
    : state.paused
      ? 'Draco — paused'
      : state.running
        ? 'Draco — active'
        : 'Draco — app offline'
  await Promise.all([
    chrome.action.setBadgeText({ tabId: tab.id, text: '' }),
    chrome.action.setIcon({ tabId: tab.id, path: iconPath }),
    chrome.action.setTitle({ tabId: tab.id, title })
  ]).catch(() => {})
  chrome.tabs.sendMessage(tab.id, { type: 'draco:state-changed', state }).catch(() => {})
}

async function refreshAllTabs() {
  const tabs = await chrome.tabs.query({}).catch(() => [])
  await Promise.all(tabs.map((tab) => setTabIndicator(tab)))
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[PREFS_KEY]?.newValue) return
  // Bounded and deduped the same way the initial load is. Taking the stored
  // arrays verbatim let the in-memory copy exceed the limits that load enforces.
  prefs = normalizePrefs(changes[PREFS_KEY].newValue)
  void syncDownloadUi()
  void refreshAllTabs()
})

/** Media seen per tab, so the badge and popup can show what is grabbable. */
async function getMedia(tabId) {
  if (tabId == null || tabId < 0) return []
  const data = await chrome.storage.session.get(`media_${tabId}`)
  return data[`media_${tabId}`] || []
}

async function setMedia(tabId, list) {
  if (tabId == null || tabId < 0) return
  if (list.length === 0) {
    await chrome.storage.session.remove(`media_${tabId}`)
  } else {
    await chrome.storage.session.set({ [`media_${tabId}`]: list })
  }
}

/**
 * URLs that the content script's link-click handler tried and that Draco
 * declined (or that are not takeable). When the browser's own navigation then
 * creates a download item, onCreated must leave it alone rather than trying to
 * take it over again. Entries expire after 30 seconds to prevent unbounded
 * growth over a long session.
 */
const PASSTHROUGH_EXPIRY_MS = 30_000

let passThroughMutex = Promise.resolve()

function addPassThrough(url) {
  passThroughMutex = passThroughMutex.then(async () => {
    const data = await chrome.storage.session.get('passThrough')
    const pt = data.passThrough || {}
    pt[url] = Date.now() + PASSTHROUGH_EXPIRY_MS

    const now = Date.now()
    for (const k of Object.keys(pt)) {
      if (pt[k] < now) delete pt[k]
    }
    await chrome.storage.session.set({ passThrough: pt })
  }).catch(() => {})
  return passThroughMutex
}

async function checkAndConsumePassThrough(url) {
  let result = false
  passThroughMutex = passThroughMutex.then(async () => {
    const data = await chrome.storage.session.get('passThrough')
    const pt = data.passThrough || {}

    let changed = false
    const now = Date.now()
    for (const k of Object.keys(pt)) {
      if (pt[k] < now) {
        delete pt[k]
        changed = true
      }
    }

    if (pt[url]) {
      delete pt[url]
      changed = true
      result = true
    }

    if (changed) {
      await chrome.storage.session.set({ passThrough: pt })
    }
  }).catch(() => {})
  
  await passThroughMutex
  return result
}

/* ------------------------------------------------------------------ */
/* Native host                                                         */
/* ------------------------------------------------------------------ */

function newRequestId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

async function callHost(message) {
  const requestId = message.requestId || newRequestId()
  const payload = { ...message, requestId }
  try {
    const reply = await chrome.runtime.sendNativeMessage(HOST, payload)
    return reply ?? { ok: false, error: 'empty reply' }
  } catch (err) {
    // The host is missing, not registered, or the app refused to start. Never
    // throw from here: callers must be able to fall back to the browser.
    return { ok: false, error: String(err?.message ?? err) }
  }
}

async function refreshConfig(force = false) {
  if (!force && Date.now() - configFetchedAt < CONFIG_TTL_MS) return config

  const reply = await callHost({ type: 'config' })
  if (reply.ok && reply.config) {
    config = reply.config
    configFetchedAt = Date.now()
    await syncDownloadUi()
  }
  return config
}

/* ------------------------------------------------------------------ */
/* Download takeover                                                   */
/* ------------------------------------------------------------------ */

// The browser remains the owner while a Save As confirmation is open. Keep
// enough state in local storage to recover a paused item after MV3 suspends
// this worker. An alarm supplies recovery even if a JS timeout is discarded.
const PENDING_PREFIX = 'dracoHandoff:'
const HANDOFF_DEADLINE_MS = 5 * 60_000
const PREPARING_GRACE_MS = 10_000
const pendingChecks = new Set()

async function finishPending(record, taken) {
  try {
    const items = await chrome.downloads.search({ id: record.downloadId }).catch(() => null)
    if (items && (!items.length || items[0].state !== 'in_progress')) {
      await chrome.storage.local.remove(`${PENDING_PREFIX}${record.downloadId}`)
      return true
    }
    if (items && !taken && !items[0].paused) {
      await chrome.storage.local.remove(`${PENDING_PREFIX}${record.downloadId}`)
      return true
    }
    if (taken) {
      await chrome.downloads.cancel(record.downloadId)
      await chrome.storage.local.remove(`${PENDING_PREFIX}${record.downloadId}`)
      await chrome.downloads.erase({ id: record.downloadId }).catch(() => {})
    } else {
      await chrome.downloads.resume(record.downloadId)
      await chrome.storage.local.remove(`${PENDING_PREFIX}${record.downloadId}`)
    }
    return true
  } catch (err) {
    console.warn('Draco could not release browser download:', err)
    return false
  }
}

async function checkPending(record) {
  if (pendingChecks.has(record.downloadId)) return
  pendingChecks.add(record.downloadId)
  let stillPending = false
  try {
    const key = `${PENDING_PREFIX}${record.downloadId}`
    const current = (await chrome.storage.local.get(key))[key]
    if (!current || current.handoffId !== record.handoffId) return
    record = current
    const items = await chrome.downloads.search({ id: record.downloadId })
    // A new onCreated handler writes its recovery record before pausing. Give
    // that short in-flight step time to finish; after a worker crash an item
    // that was never paused simply remains with the browser.
    if (record.stage === 'preparing' && Date.now() < record.preparingUntil &&
        items.length && items[0].state === 'in_progress') {
      setTimeout(() => void checkPending(record), 2000)
      return
    }
    if (!items.length || items[0].state !== 'in_progress' || !items[0].paused) {
      const cleared = await callHost({ type: 'handoffCancel', handoffId: record.handoffId })
      if (cleared.ok) await chrome.storage.local.remove(key)
      else setTimeout(() => void checkPending(record), 2000)
      return
    }
    const expired = Date.now() >= record.deadline
    const reply = await callHost({
      type: expired ? 'handoffCancel' : 'handoffStatus',
      handoffId: record.handoffId
    })
    if (reply.ok && reply.pending && record.stage === 'requesting') {
      record.stage = 'pending'
      await chrome.storage.local.set({ [key]: record })
    }
    if (reply.ok && reply.taken) {
      stillPending = !(await finishPending(record, true))
    } else if (expired || (reply.ok && !reply.pending && record.stage !== 'requesting')) {
      stillPending = !(await finishPending(record, false))
    } else {
      stillPending = true
    }
  } catch (err) {
    console.warn('Draco confirmation status failed:', err)
    stillPending = Date.now() < record.deadline
    if (!stillPending) stillPending = !(await finishPending(record, false))
  } finally {
    pendingChecks.delete(record.downloadId)
  }
  if (stillPending) setTimeout(() => void checkPending(record), 2000)
}

async function recoverPending() {
  const stored = await chrome.storage.local.get(null)
  for (const [key, record] of Object.entries(stored)) {
    if (key.startsWith(PENDING_PREFIX) && record?.handoffId && Number.isInteger(record.downloadId)) {
      void checkPending(record)
    }
  }
}

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'draco-handoffs') {
      void recoverPending()
      void probeApp(true).then((status) => status.running ? refreshConfig() : undefined)
    }
  })
  void chrome.alarms.create('draco-handoffs', { periodInMinutes: 0.5 })
}
void recoverPending()
void prefsReady.then(() => probeApp()).then((status) => status.running ? refreshConfig() : undefined)

function extensionOf(name) {
  const match = /\.([a-z0-9]{1,10})$/i.exec(name || '')
  return match ? match[1].toLowerCase() : ''
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * Decides whether Draco should claim a download. Runs before any handoff so a
 * download that is clearly the browser's business never leaves the browser.
 */
function shouldTakeOver(item, rules) {
  if (!rules.enabled) return false

  // Nothing to hand over: these have no URL the app could re-request.
  if (!item.url || !/^https?:/i.test(item.finalUrl || item.url)) return false

  const host = hostnameOf(item.finalUrl || item.url)
  if (rules.excludeHosts.some((h) => host === h || host.endsWith('.' + h))) return false

  if (rules.extensions.length > 0) {
    const ext = extensionOf(item.filename) || extensionOf(item.url)
    if (!rules.extensions.includes(ext)) return false
  }

  // A known-small file is not worth the round trip; an unknown size (-1) is,
  // because that is exactly the streaming case Draco handles better.
  if (item.totalBytes > 0 && item.totalBytes < rules.minSize) return false

  return true
}

/**
 * The same rules as `shouldTakeOver`, minus everything that needs a live
 * DownloadItem. A link click has a URL and nothing else - no size, no MIME - so
 * the size threshold cannot apply and the extension list is matched against the
 * path.
 */
function isTakeableUrl(url, rules) {
  if (!/^https?:/i.test(url)) return false

  const host = hostnameOf(url)
  if (rules.excludeHosts.some((h) => host === h || host.endsWith('.' + h))) return false

  if (rules.extensions.length > 0) {
    let path = ''
    try {
      path = new URL(url).pathname
    } catch {
      return false
    }
    if (!rules.extensions.includes(extensionOf(path))) return false
  }

  return true
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.cn', 'net.cn', 'org.cn', 'edu.cn', 'gov.cn',
  'com.tr', 'net.tr', 'org.tr', 'edu.tr', 'gov.tr',
  'com.mx', 'co.nz', 'co.za', 'co.in', 'co.kr', 'com.tw', 'com.hk', 'com.sg',
  'com.ar', 'com.pl', 'co.il', 'com.ua', 'com.vn', 'com.my', 'com.ph',
  'com.pk', 'com.eg', 'com.ng', 'com.sa', 'com.co', 'com.pe'
])

function registrableSite(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  if (!host) return ''
  if (host === 'localhost' || host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return host
  }
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return parts.join('.')
  const lastTwo = parts.slice(-2).join('.')
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.')
  }
  return lastTwo
}

function isSameSite(urlA, urlB) {
  try {
    const a = new URL(urlA)
    const b = new URL(urlB)
    if (a.protocol !== b.protocol) return false
    const siteA = registrableSite(a.hostname)
    const siteB = registrableSite(b.hostname)
    return Boolean(siteA && siteB && siteA === siteB)
  } catch {
    return false
  }
}

async function cookieHeaderFor(url, sender) {
  try {
    const cookies = await chrome.cookies.getAll({ url })
    if (!cookies || cookies.length === 0) return ''
    let filtered = cookies
    if (sender) {
      const isSubframe = typeof sender.frameId === 'number' && sender.frameId !== 0
      const initiatingUrl = sender.url || sender.tab?.url || ''
      let sameSite = false
      if (initiatingUrl) {
        if (isSubframe) {
          sameSite = Boolean(sender.tab?.url) && isSameSite(initiatingUrl, url) && isSameSite(sender.tab.url, url)
        } else {
          sameSite = isSameSite(initiatingUrl, url)
        }
      }
      if (!sameSite) {
        filtered = cookies.filter((c) => {
          const policy = String(c.sameSite || 'unspecified').toLowerCase()
          if (policy === 'strict') return false
          if (isSubframe && (policy === 'lax' || policy === 'unspecified')) return false
          return true
        })
      }
    }
    return filtered.map((c) => `${c.name}=${c.value}`).join('; ')
  } catch {
    return ''
  }
}

const LINK_CLICK_WINDOW_MS = 10_000
const LINK_CLICK_MAX_PER_WINDOW = 5
const linkClickTimestamps = new Map()

function allowLinkClick(tabId) {
  const key = typeof tabId === 'number' ? tabId : 'global'
  const now = Date.now()
  const recent = (linkClickTimestamps.get(key) ?? []).filter((t) => now - t < LINK_CLICK_WINDOW_MS)
  if (recent.length >= LINK_CLICK_MAX_PER_WINDOW) {
    linkClickTimestamps.set(key, recent)
    return false
  }
  recent.push(now)
  linkClickTimestamps.set(key, recent)
  return true
}

// onCreated precedes filename determination in Chromium. Keep its work visible
// to that listener so the Save As prompt waits for the ownership decision.
const downloadTakeovers = new Map()
chrome.downloads.onCreated.addListener((item) => {
  const task = takeOverDownload(item)
  downloadTakeovers.set(item.id, task)
  void task.finally(() => downloadTakeovers.delete(item.id)).catch(() => {})
  return task
})

chrome.downloads.onDeterminingFilename?.addListener((item, suggest) => {
  let released = false
  const release = () => {
    if (released) return
    released = true
    clearTimeout(timer)
    suggest()
  }
  // Chromium imposes its own filename-listener timeout. Never hold the browser
  // indefinitely if the host hangs or Draco's confirmation stays open.
  const timer = setTimeout(release, 10_000)
  void (async () => {
    await downloadTakeovers.get(item.id)
    while (!released) {
      const key = `${PENDING_PREFIX}${item.id}`
      const stored = await chrome.storage.local.get(key)
      if (!stored[key]) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  })().catch((err) => console.warn('Draco filename handoff failed:', err)).finally(release)
  return true
})

async function takeOverDownload(item) {
  if (item.startTime) {
    const age = Date.now() - new Date(item.startTime).getTime()
    if (age > 10_000) return // Ignore old downloads re-emitted by the browser on startup
  }

  if (item.finalUrl && await checkAndConsumePassThrough(item.finalUrl)) return
  if (item.url && await checkAndConsumePassThrough(item.url)) return

  /*
   * Save recovery state, then pause before any native-host work. The first
   * host message may cold-start Draco and take seconds; keeping the browser
   * item paused avoids racing the desktop transfer.
   */
  let paused = false
  const handoffId = newRequestId()
  const record = {
    downloadId: item.id,
    handoffId,
    deadline: Date.now() + HANDOFF_DEADLINE_MS,
    preparingUntil: Date.now() + PREPARING_GRACE_MS,
    stage: 'preparing'
  }
  // Persist ownership *before* pausing. If MV3 suspends us as pause resolves,
  // the alarm can still find and release the browser item.
  try {
    await chrome.storage.local.set({ [`${PENDING_PREFIX}${item.id}`]: record })
  } catch (err) {
    console.warn('Draco could not track browser download:', err)
    return
  }
  try {
    await chrome.downloads.pause(item.id)
    paused = true
  } catch {
    // If it's too fast, we might not be able to pause it.
  }

  if (paused) {
    try {
      record.stage = 'requesting'
      await chrome.storage.local.set({ [`${PENDING_PREFIX}${item.id}`]: record })
    } catch (err) {
      console.warn('Draco could not track paused browser download:', err)
      await chrome.downloads.resume(item.id).catch(() => {})
      return
    }
  } else {
    await chrome.storage.local.remove(`${PENDING_PREFIX}${item.id}`).catch(() => {})
  }

  const resume = async () => {
    if (!paused) return
    try {
      await chrome.downloads.resume(item.id)
      await chrome.storage.local.remove(`${PENDING_PREFIX}${item.id}`)
    } catch {}
  }

  try {
    const sourceTab = item.tabId >= 0 ? await chrome.tabs.get(item.tabId).catch(() => null) : null
    if (!(await stateForTab(sourceTab)).active) {
      await resume()
      return
    }

    const url = item.finalUrl || item.url
    const rules = await refreshConfig()
    if (!shouldTakeOver(item, rules)) {
      await resume()
      return
    }

    const [cookie, tab] = await Promise.all([
      cookieHeaderFor(url, sourceTab ? { tab: sourceTab } : undefined),
      Promise.resolve(sourceTab)
    ])

    const reply = await callHost({
      type: 'download',
      requestId: handoffId,
      handoffExpiresAt: record.deadline,
      url,
      filename: item.filename ? item.filename.split(/[\\/]/).pop() : undefined,
      referer: item.referrer || tab?.url || undefined,
      cookie: cookie || undefined,
      userAgent: navigator.userAgent,
      size: item.totalBytes > 0 ? item.totalBytes : null,
      mimeType: item.mime || null
    })

    if (reply.ok && reply.pending && reply.handoffId && paused) {
      try {
        record.stage = 'pending'
        await chrome.storage.local.set({ [`${PENDING_PREFIX}${item.id}`]: record })
      } catch (err) {
        const decision = await callHost({ type: 'handoffCancel', handoffId: reply.handoffId })
        if (!(decision.ok && decision.taken)) {
          await resume()
          return
        }
        try {
          await chrome.downloads.cancel(item.id)
          await chrome.downloads.erase({ id: item.id })
        } catch {}
        return
      }
      void checkPending(record)
      return
    }

    if (reply.ok && reply.pending && reply.handoffId && !paused) {
      const decision = await callHost({ type: 'handoffCancel', handoffId: reply.handoffId })
      if (decision.ok && decision.taken) {
        try {
          await chrome.downloads.cancel(item.id)
          await chrome.downloads.erase({ id: item.id })
        } catch {}
      }
      return
    }

    let taken = reply.ok && reply.taken
    if (!reply.ok) {
      const decision = await callHost({ type: 'handoffCancel', handoffId })
      if (!decision.ok && paused) {
        void checkPending(record)
        return
      }
      taken = decision.ok && decision.taken
    }
    if (!taken) {
      console.warn('Draco did not take the download:', reply.error ?? 'declined')
      await resume()
      return
    }
  } catch (err) {
    // Any unexpected failure here must never leave the user's download paused
    // for the life of the item - give it back to the browser instead.
    console.warn('Draco takeover failed:', err)
    await resume()
    return
  }

  if (paused) await finishPending(record, true)
  else {
    try {
      await chrome.downloads.cancel(item.id)
      await chrome.downloads.erase({ id: item.id })
    } catch {}
  }
}

/* ------------------------------------------------------------------ */
/* Context menus                                                       */
/* ------------------------------------------------------------------ */

const MENUS = [
  { id: 'draco-link', title: 'Download with Draco', contexts: ['link'] },
  { id: 'draco-image', title: 'Download image with Draco', contexts: ['image'] },
  { id: 'draco-media', title: 'Download media with Draco', contexts: ['video', 'audio'] },
  { id: 'draco-all-links', title: 'Download all links with Draco', contexts: ['page'] },
  { id: 'draco-all-images', title: 'Download all images with Draco', contexts: ['page'] }
]

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    for (const menu of MENUS) chrome.contextMenus.create(menu)
  })
})

function isYouTubePage(url) {
  try {
    const parsed = new URL(url)
    return (
      /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(parsed.hostname) ||
      /(^|\.)youtu\.be$/i.test(parsed.hostname)
    )
  } catch {
    return false
  }
}

function youtubeVideoId(url) {
  try {
    const parsed = new URL(url)
    if (/(^|\.)youtu\.be$/i.test(parsed.hostname)) {
      return parsed.pathname.replace(/^\//, '').split('/')[0] || null
    }
    if (!/(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(parsed.hostname)) return null
    return (
      parsed.searchParams.get('v') ||
      (/^\/(?:shorts|embed|live)\/([^/?#]+)/i.exec(parsed.pathname) || [])[1] ||
      null
    )
  } catch {
    return null
  }
}

const youtubePrimeRequests = new Map()

/** Warms links from tab navigation even if the content script has not loaded yet. */
async function primeYouTubeUrl(url) {
  const videoId = youtubeVideoId(url)
  if (!videoId) return { ok: false, primed: false }
  await prefsReady
  if (prefs.paused || prefs.excludedVideoIds.includes(`youtube:${videoId}`)) {
    return { ok: false, primed: false, reason: 'disabled' }
  }

  const active = youtubePrimeRequests.get(videoId)
  if (active) return active

  const request = (async () => {
    const cookie = await cookieHeaderFor(url)
    const reply = await callHost({
      type: 'youtubePrime',
      pageUrl: url,
      referer: url,
      cookie: cookie || undefined,
      userAgent: navigator.userAgent
    })
    console.debug(
      reply?.ok && reply?.primed
        ? `[Draco] links ready for ${videoId}`
        : `[Draco] link preparation failed for ${videoId}: ${reply?.error ?? 'unknown error'}`
    )
    return reply
  })().finally(() => youtubePrimeRequests.delete(videoId))

  youtubePrimeRequests.set(videoId, request)
  return request
}

/**
 * The quality ladder straight out of the page.
 *
 * YouTube already parsed its player response in order to play the video, so the
 * whole ladder is sitting in the tab for free. Reading it here is the difference
 * between a menu that appears the moment the button is pressed and one that
 * appears after yt-dlp has spent six seconds asking YouTube the same question.
 *
 * Direct URLs are included only when they point at the matching itag on
 * Google's media CDN. Those are the resources the browser is already playing,
 * so using them removes the extractor wait after the final Download click.
 */
async function youTubePageFormats(tab) {
  if (!tab || typeof tab.id !== 'number' || tab.id < 0) return null

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: () => {
        const wanted =
          new URLSearchParams(location.search).get('v') ||
          (/^\/(?:shorts|embed|live)\/([^/?#]+)/.exec(location.pathname) || [])[1] ||
          null

        const sources = []
        try {
          // The live player, asked directly. Unlike the page globals below this
          // always describes the video currently loaded, so it survives the
          // in-page navigations YouTube does instead of real page loads.
          const player = document.querySelector('#movie_player')
          if (player && typeof player.getPlayerResponse === 'function') {
            const live = player.getPlayerResponse()
            if (live) sources.push(live)
          }
        } catch {}
        try {
          if (window.ytInitialPlayerResponse) sources.push(window.ytInitialPlayerResponse)
        } catch {}
        try {
          const raw =
            window.ytplayer && window.ytplayer.config && window.ytplayer.config.args
              ? window.ytplayer.config.args.raw_player_response
              : null
          if (raw) sources.push(typeof raw === 'string' ? JSON.parse(raw) : raw)
        } catch {}

        for (const response of sources) {
          const details = response && response.videoDetails
          const streaming = response && response.streamingData
          if (!details || !streaming) continue

          // YouTube is a single-page app and these globals outlive the video
          // that set them. A stale ladder is worse than none: it would offer
          // qualities belonging to something the user is no longer watching.
          if (wanted && details.videoId && details.videoId !== wanted) continue

          const all = [].concat(streaming.formats || [], streaming.adaptiveFormats || [])
          const formats = []
          let directCount = 0
          let cipherCount = 0
          for (const format of all) {
            if (!format || typeof format.itag !== 'number') continue
            let directUrl = null
            try {
              const parsed = new URL(format.url)
              if (
                parsed.protocol === 'https:' &&
                /(^|\.)googlevideo\.com$/i.test(parsed.hostname) &&
                /\/videoplayback$/i.test(parsed.pathname) &&
                parsed.searchParams.get('itag') === String(format.itag)
              ) {
                directUrl = parsed.href
                directCount++
              }
            } catch {}
            if (!directUrl && (format.signatureCipher || format.cipher)) cipherCount++
            formats.push({
              itag: format.itag,
              mimeType: typeof format.mimeType === 'string' ? format.mimeType.slice(0, 200) : null,
              bitrate: Number(format.bitrate) || null,
              width: Number(format.width) || null,
              height: Number(format.height) || null,
              fps: Number(format.fps) || null,
              contentLength: Number(format.contentLength) || null,
              url: directUrl
            })
            if (formats.length >= 100) break
          }

          if (formats.length > 0) {
            return {
              title: details.title || '',
              formats,
              diagnostics: {
                formats: formats.length,
                direct: directCount,
                ciphered: cipherCount,
                sabr: Boolean(streaming.serverAbrStreamingUrl)
              }
            }
          }
        }

        return null
      }
    })

    const first = results && results[0]
    return (first && first.result) || null
  } catch {
    return null
  }
}

async function sendYouTube(tab) {
  const cookie = await cookieHeaderFor(tab.url)
  const page = await youTubePageFormats(tab)
  if (page?.diagnostics) console.debug('Draco YouTube ladder', page.diagnostics)
  const reply = await callHost({
    type: 'youtube',
    pageUrl: tab.url,
    pageTitle: page?.title || tab.title || '',
    referer: tab.url,
    cookie: cookie || undefined,
    userAgent: navigator.userAgent,
    pageFormats: page?.formats
  })

  notify(
    reply?.ok
      ? 'YouTube video sent to Draco'
      : `YouTube extraction failed: ${reply?.error ?? 'unknown error'}`
  )
}

/** Cap matching the app's own MAX_BATCH_ITEMS, so a frame is never rejected whole. */
const MAX_BATCH_ITEMS = 500

async function sendUrls(urls, referer) {
  const unique = [...new Set(urls.filter((u) => /^https?:/i.test(u)))]
  if (unique.length === 0) {
    notify('No downloadable links were found on this page')
    return { ok: false, error: 'No downloadable links were found' }
  }

  // One link asks where to save it, the way IDM does.
  const senderHint = referer ? { url: referer } : undefined
  if (unique.length === 1) {
    const url = unique[0]
    const cookie = await cookieHeaderFor(url, senderHint)
    const requestId = typeof newRequestId === 'function' ? newRequestId() : undefined
    const reply = await callHost({
      type: 'download',
      requestId,
      handoffExpiresAt: Date.now() + (typeof HANDOFF_DEADLINE_MS !== 'undefined' ? HANDOFF_DEADLINE_MS : 3000),
      url,
      referer,
      cookie: cookie || undefined,
      userAgent: navigator.userAgent,
      bulk: false
    })
    notify(reply.ok && (reply.taken || reply.pending) ? 'Sent the download to Draco' : 'Draco did not accept the link')
    return { ...reply, ok: Boolean(reply.ok && (reply.taken || reply.pending)) }
  }

  /*
   * Everything else goes in one frame.
   *
   * `sendNativeMessage` starts a fresh draco-host.exe for every call, so the
   * per-link loop this replaced meant one process launch, one pipe connection
   * and one log append per link - two hundred of each on a page of two hundred
   * links, strictly in sequence. The cookies still have to be gathered per URL
   * because they are per-origin, but that is all in-process.
   */
  const capped = unique.slice(0, MAX_BATCH_ITEMS)
  const items = await Promise.all(
    capped.map(async (url) => {
      const cookie = await cookieHeaderFor(url, senderHint)
      return { url, ...(cookie ? { cookie } : {}) }
    })
  )

  const reply = await callHost({
    type: 'downloadBatch',
    referer,
    userAgent: navigator.userAgent,
    items
  })

  const queued = reply.ok && typeof reply.queued === 'number' ? reply.queued : 0
  const dropped = unique.length - capped.length
  notify(
    queued > 0
      ? `Sent ${queued} download${queued === 1 ? '' : 's'} to Draco` +
          (dropped > 0 ? ` (${dropped} beyond the ${MAX_BATCH_ITEMS} link limit were skipped)` : '')
      : `Draco did not accept the links${reply.error ? `: ${reply.error}` : ''}`
  )
  return { ...reply, ok: queued > 0, queued }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!(await stateForTab(tab, true)).active) {
    notify('Draco is offline, paused, or excluded on this page')
    return
  }
  const referer = tab?.url

  if (info.menuItemId === 'draco-link' && info.linkUrl) {
    await sendUrls([info.linkUrl], referer)
    return
  }

  if (info.menuItemId === 'draco-media' && tab?.url && isYouTubePage(tab.url)) {
    await sendYouTube(tab)
    return
  }

  if ((info.menuItemId === 'draco-image' || info.menuItemId === 'draco-media') && info.srcUrl) {
    await sendUrls([info.srcUrl], referer)
    return
  }

  if (info.menuItemId === 'draco-all-links' || info.menuItemId === 'draco-all-images') {
    if (!tab?.id) return
    const wantImages = info.menuItemId === 'draco-all-images'

    // Collected in the page rather than from the SW, because only the page has
    // the live DOM after scripts have run.
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [wantImages],
      func: (images) =>
        images
          ? [...document.querySelectorAll('img')].map((el) => el.src)
          : [...document.querySelectorAll('a, area')].map((el) => el.href)
    })

    await sendUrls(result?.result ?? [], referer)
  }
})

/* ------------------------------------------------------------------ */
/* Media sniffing                                                      */
/* ------------------------------------------------------------------ */

/**
 * MV3 removed *blocking* webRequest, not observation. Watching requests go by is
 * still allowed, which is all a stream sniffer needs.
 */
const MEDIA_PATTERNS = [
  { re: /\.m3u8(\?|$)/i, kind: 'hls' },
  { re: /\.mpd(\?|$)/i, kind: 'dash' },
  { re: /\.(mp4|webm|mkv|mov|flac|mp3|m4a|ogg)(\?|$)/i, kind: 'file' }
]

const HLS_CONTENT_TYPE = /^(?:application|audio)\/(?:vnd\.apple\.|x-)?mpegurl$/i
const DASH_CONTENT_TYPE = /^application\/dash\+xml$/i

function classify(url) {
  for (const { re, kind } of MEDIA_PATTERNS) {
    if (re.test(url)) return kind
  }
  return null
}

/** Hosts that only ever serve adaptive chunks, never a whole file. */
const ADAPTIVE_HOSTS = /(^|\.)(googlevideo\.com|ytimg\.com|ttvnw\.net|nflxvideo\.net)$/i

const tabLocks = new Map()
const requestContexts = new Map()

function requestContext(details) {
  const referer = [details.documentUrl, details.originUrl, details.initiator]
    .find((value) => typeof value === 'string' && /^https?:/i.test(value))
  const origin = typeof details.initiator === 'string' && /^https?:/i.test(details.initiator)
    ? details.initiator
    : undefined
  return { referer, origin }
}

const BLOCKED_CAPTURED_HEADERS = new Set([
  'accept-encoding', 'connection', 'content-length', 'host', 'proxy-authorization',
  'proxy-connection', 'range', 'transfer-encoding', 'upgrade'
])

/**
 * Preserve the request fingerprint that actually succeeded in the browser.
 * Range and connection-management headers stay under Draco's control.
 */
function capturedHeaders(headers = []) {
  const result = {}
  for (const header of headers) {
    const name = String(header.name || '').trim().toLowerCase()
    const value = typeof header.value === 'string' ? header.value : ''
    if (!name || !value || BLOCKED_CAPTURED_HEADERS.has(name)) continue
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) continue
    if (Object.keys(result).length >= 40) break
    result[name] = value.slice(0, name === 'cookie' ? 1_000_000 : 16_384)
  }
  return result
}

async function remember(tabId, mediaUrl, kind, context = {}) {
  let p = tabLocks.get(tabId) || Promise.resolve()
  p = p.then(async () => {
    const list = await getMedia(tabId)
    // A player re-requests the same playlist constantly; one entry is enough.
    const existing = list.find((m) => m.mediaUrl === mediaUrl)
    if (existing) {
      existing.kind = kind
      existing.referer = context.referer || existing.referer
      existing.origin = context.origin || existing.origin
      existing.requestHeaders = { ...existing.requestHeaders, ...context.requestHeaders }
      existing.at = Date.now()
      await setMedia(tabId, list)
      return
    }

    list.push({ mediaUrl, kind, ...context, at: Date.now() })
    // Keep the list bounded: a long live stream would otherwise grow forever.
    const bounded = list.slice(-40)
    await setMedia(tabId, bounded)

    chrome.tabs.sendMessage(tabId, { type: 'draco:media-count', count: bounded.length }).catch(() => {})
  }).catch(() => {})
  tabLocks.set(tabId, p)
}

/**
 * Ranks what was seen on a page. A playlist beats a loose media file: it is the
 * whole programme rather than one of its parts, and Draco can reassemble it.
 */
const KIND_RANK = { hls: 0, dash: 0, file: 1 }

function pickBest(list) {
  return [...list].sort(
    (a, b) => (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9) || b.at - a.at
  )[0]
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return
    const kind = classify(details.url)
    if (!kind) return
    remember(details.tabId, details.url, kind, requestContext(details))
  },
  { urls: ['<all_urls>'] }
)

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return
    const context = {
      ...requestContext(details),
      requestHeaders: capturedHeaders(details.requestHeaders)
    }
    requestContexts.set(details.requestId, context)
    if (requestContexts.size > 500) requestContexts.delete(requestContexts.keys().next().value)
    const kind = classify(details.url)
    if (!kind) return
    remember(details.tabId, details.url, kind, context)
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders']
)

/**
 * Plenty of sites serve video from a URL with no extension in it at all - an
 * API path, a signed CDN link. The response headers say what it really is, and
 * observing those catches everything the URL patterns miss.
 */
chrome.webRequest.onErrorOccurred?.addListener(
  (details) => {
    requestContexts.delete(details.requestId)
  },
  { urls: ['<all_urls>'] }
)

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return
    const headers = details.responseHeaders ?? []
    const type = (headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '')
      .split(';', 1)[0]
      .trim()
    const adaptiveKind = HLS_CONTENT_TYPE.test(type) ? 'hls' : DASH_CONTENT_TYPE.test(type) ? 'dash' : null
    const urlKind = classify(details.url)
    const context = { ...requestContext(details), ...requestContexts.get(details.requestId) }
    requestContexts.delete(details.requestId)
    if (adaptiveKind || urlKind === 'hls' || urlKind === 'dash') {
      remember(details.tabId, details.url, adaptiveKind || urlKind, context)
      return
    }
    if (!/^(video|audio)\//i.test(type)) return

    // Adaptive players fetch thousands of tiny media chunks that are useless on
    // their own; counting them would bury anything actually downloadable.
    if (ADAPTIVE_HOSTS.test(hostnameOf(details.url))) return

    const length = Number(
      headers.find((h) => h.name.toLowerCase() === 'content-length')?.value ?? 0
    )
    if (length > 0 && length < 512 * 1024) return

    remember(details.tabId, details.url, 'file', context)
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
)

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTimeout(indicatorTimers.get(tabId))
  indicatorTimers.delete(tabId)
  linkClickTimestamps.delete(tabId)
  // The per-tab serialisation chain outlived the tab it was serialising for.
  tabLocks.delete(tabId)
  void chrome.storage.session.remove(`media_${tabId}`)
})
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    const prev = tabLocks.get(tabId) || Promise.resolve()
    const next = prev.then(() => chrome.storage.session.remove(`media_${tabId}`)).catch(() => {})
    tabLocks.set(tabId, next)
    chrome.action.setBadgeText({ tabId, text: '' })
  }

  const url = changeInfo.url || tab.url
  if (url && youtubeVideoId(url)) void primeYouTubeUrl(url)
  scheduleTabIndicator(tab)
})

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs.get(tabId).then((tab) => setTabIndicator(tab)).catch(() => {})
})

// Reloading the extension should prepare a YouTube tab that is already open;
// requiring another refresh here is both surprising and easy to miss in tests.
void prefsReady.then(() => refreshAllTabs()).catch(() => {})

/* ------------------------------------------------------------------ */
/* Messages from the popup and content script                          */
/* ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  ;(async () => {
    const messageTab = sender.tab ?? (
      typeof message?.tabId === 'number'
        ? await chrome.tabs.get(message.tabId).catch(() => null)
        : null
    )

    switch (message?.type) {
      case 'draco:page-state': {
        const state = await stateForTab(messageTab, message.force === true)
        if (messageTab) void setTabIndicator(messageTab)
        sendResponse(state)
        return
      }

      case 'draco:set-paused': {
        await prefsReady
        await savePrefs({ ...prefs, paused: message.paused === true })
        sendResponse(await stateForTab(messageTab, true))
        return
      }

      case 'draco:set-exclusion': {
        await prefsReady
        const state = await stateForTab(messageTab)
        const kind = message.kind === 'channel' ? 'channel' : 'video'
        const id = kind === 'channel' ? state.channelId : state.videoId
        if (!id) {
          sendResponse({ ok: false, error: `No ${kind} identity is available on this page` })
          return
        }
        const key = kind === 'channel' ? 'excludedChannelIds' : 'excludedVideoIds'
        const values = new Set(prefs[key])
        if (message.excluded === false) values.delete(id)
        else values.add(id)
        await savePrefs({ ...prefs, [key]: [...values] })
        sendResponse({ ok: true, state: await stateForTab(messageTab) })
        return
      }

      case 'draco:list-media': {
        const tabId = message.tabId ?? sender.tab?.id
        const list = await getMedia(tabId)
        sendResponse({ media: list })
        return
      }

      case 'draco:resolve-youtube': {
        const tab = sender.tab
        if (!(await stateForTab(tab)).active) {
          sendResponse({ ok: false, error: 'Draco is offline, paused, or excluded on this page' })
          return
        }
        if (!tab?.url) {
          sendResponse({ ok: false, error: 'No active YouTube page' })
          return
        }

        const cookie = await cookieHeaderFor(tab.url)
        const page = await youTubePageFormats(tab)
        if (page?.diagnostics) console.debug('Draco YouTube ladder', page.diagnostics)
        const reply = await callHost({
          type: 'youtube',
          pageUrl: tab.url,
          pageTitle: page?.title || tab.title || '',
          referer: tab.url,
          cookie: cookie || undefined,
          userAgent: navigator.userAgent,
          pageFormats: page?.formats
        })

        sendResponse(reply)
        return
      }

      case 'draco:prime-youtube': {
        const tab = sender.tab
        if (!(await stateForTab(tab)).active) {
          sendResponse({ ok: false, primed: false, reason: 'disabled' })
          return
        }
        if (!tab?.url || !isYouTubePage(tab.url)) {
          sendResponse({ ok: false, primed: false })
          return
        }

        const reply = await primeYouTubeUrl(tab.url)
        sendResponse(reply)
        return
      }

      case 'draco:grab-best': {
        const tab = sender.tab
        if (!(await stateForTab(tab)).active) {
          sendResponse({ ok: false, error: 'Draco is offline, paused, or excluded on this page' })
          return
        }
        if (message.postUrl) {
          let postUrl
          try {
            const post = new URL(message.postUrl)
            const page = new URL(tab?.url ?? '')
            if (!/(^|\.)(x\.com|twitter\.com)$/i.test(page.hostname) ||
                !/(^|\.)(x\.com|twitter\.com)$/i.test(post.hostname)) {
              throw new Error('Invalid X post')
            }
            const match = /^\/([A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status\/(\d+)/i.exec(post.pathname)
            if (!match) throw new Error('Invalid X post status')
            postUrl = `${post.origin}/${match[1]}/status/${match[2]}`
          } catch {
            sendResponse({ ok: false, error: 'Open a specific X post and try again.' })
            return
          }
          const cookie = await cookieHeaderFor(postUrl)
          const reply = await callHost({
            type: 'media',
            pageUrl: postUrl,
            pageTitle: '',
            mediaUrl: postUrl,
            kind: 'file',
            referer: postUrl,
            cookie: cookie || undefined,
            userAgent: navigator.userAgent
          })
          sendResponse(reply.ok ? { ok: true } : { ok: false, error: reply.error })
          return
        }
        const list = await getMedia(tab?.id)

        // The page's own <video src> is the most reliable thing there is when
        // it is a plain URL: no guessing about which of forty sniffed requests
        // was the one being watched.
        const capturedDirect = list.find((item) => item.mediaUrl === message.videoSrc)
        const direct = /^https?:/i.test(message.videoSrc ?? '')
          ? {
              ...capturedDirect,
              mediaUrl: message.videoSrc,
              kind: classify(message.videoSrc) ?? capturedDirect?.kind ?? 'file'
            }
          : null

        let best = direct
        if (!best) {
          const candidate = pickBest(list)
          // If the video is an adaptive blob, a single loose file (like success.mp3)
          // sniffed from the page is definitely not the video.
          if (candidate && (!message.adaptive || candidate.kind !== 'file')) {
            best = candidate
          }
        }

        if (!best) {
          sendResponse({ ok: false, reason: message.adaptive ? 'adaptive' : 'none' })
          return
        }

        const cookie = await cookieHeaderFor(best.mediaUrl, sender)
        const relatedMediaUrls = list
          .filter((item) => item.kind === 'hls' && item.mediaUrl !== best.mediaUrl)
          .map((item) => item.mediaUrl)
          .slice(0, 20)
        const reply = await callHost({
          type: 'media',
          pageUrl: tab?.url ?? '',
          pageTitle: tab?.title ?? '',
          mediaUrl: best.mediaUrl,
          relatedMediaUrls,
          subtitles: message.subtitles,
          kind: best.kind,
          // DOM dimensions describe this URL only when the element exposed a
          // direct HTTP source. A blob-backed player and a sniffed playlist
          // cannot safely be correlated on pages containing several players.
          width: direct ? Number(message.videoWidth) || null : null,
          height: direct ? Number(message.videoHeight) || null : null,
          // Once Chrome exposed the real outgoing headers, absence matters too:
          // adding an inferred Referer that the browser did not send can make a
          // signed CDN request fail with 403.
          referer: best.requestHeaders
            ? best.requestHeaders.referer
            : best.referer || tab?.url,
          origin: best.requestHeaders
            ? best.requestHeaders.origin
            : best.origin,
          cookie: best.requestHeaders?.cookie || cookie || undefined,
          userAgent: best.requestHeaders?.['user-agent'] || navigator.userAgent,
          extraHeaders: best.requestHeaders
        })

        sendResponse(reply.ok ? { ok: true } : { ok: false, error: reply.error })
        return
      }

      case 'draco:send-media': {
        const tab = sender.tab ?? (message.tabId ? await chrome.tabs.get(message.tabId) : null)
        if (!(await stateForTab(tab)).active) {
          sendResponse({ ok: false, error: 'Draco is offline, paused, or excluded on this page' })
          return
        }
        if (/(^|\.)(x\.com|twitter\.com)$/i.test(new URL(tab?.url || 'about:blank').hostname)) {
          const page = new URL(tab.url)
          const match = /^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status\/\d+(?:\/|$)/i.exec(page.pathname)
          if (!match) {
            sendResponse({ ok: false, error: 'Open the X post, or click Draco on its video in the feed.' })
            return
          }
          const postUrl = `${page.origin}${match[0].replace(/\/$/, '')}`
          const cookie = await cookieHeaderFor(postUrl, sender.tab ? sender : (tab ? { tab } : undefined))
          const reply = await callHost({
            type: 'media', pageUrl: postUrl, pageTitle: '', mediaUrl: postUrl,
            kind: 'file', referer: postUrl, cookie: cookie || undefined,
            userAgent: navigator.userAgent
          })
          sendResponse(reply.ok ? { ok: true } : { ok: false, error: reply.error })
          return
        }
        const cookie = await cookieHeaderFor(message.mediaUrl, sender.tab ? sender : (tab ? { tab } : undefined))
        const captured = (await getMedia(tab?.id)).find((item) => item.mediaUrl === message.mediaUrl)
        const relatedMediaUrls = (await getMedia(tab?.id))
          .filter((item) => item.kind === 'hls' && item.mediaUrl !== message.mediaUrl)
          .map((item) => item.mediaUrl)
          .slice(0, 20)
        const reply = await callHost({
          type: 'media',
          pageUrl: tab?.url ?? '',
          pageTitle: tab?.title ?? '',
          mediaUrl: message.mediaUrl,
          relatedMediaUrls,
          kind: message.kind ?? 'file',
          referer: captured?.requestHeaders
            ? captured.requestHeaders.referer
            : captured?.referer || tab?.url,
          origin: captured?.requestHeaders
            ? captured.requestHeaders.origin
            : captured?.origin,
          cookie: captured?.requestHeaders?.cookie || cookie || undefined,
          userAgent: captured?.requestHeaders?.['user-agent'] || navigator.userAgent,
          extraHeaders: captured?.requestHeaders
        })
        sendResponse(reply)
        return
      }

      case 'draco:dom-media': {
        const tabId = sender.tab?.id
        if (typeof tabId !== 'number' || !Array.isArray(message.items)) {
          sendResponse({ ok: false })
          return
        }
        for (const item of message.items.slice(0, 50)) {
          if (!item || typeof item.url !== 'string' || !/^https?:/i.test(item.url)) continue
          await remember(tabId, item.url, classify(item.url) ?? 'file', {
            referer: sender.url || sender.tab?.url,
            origin: sender.origin
          })
        }
        sendResponse({ ok: true })
        return
      }

      case 'draco:link-click': {
        if (!(await stateForTab(sender.tab)).active) {
          await addPassThrough(message.url)
          sendResponse({ taken: false })
          return
        }
        if (!allowLinkClick(sender.tab?.id)) {
          await addPassThrough(message.url)
          sendResponse({ taken: false, error: 'rate limited' })
          return
        }
        const rules = await refreshConfig()
        const url = message.url

        async function ignoreUrl(u) {
          // Store the exemption before replaying the click. The browser can
          // create its DownloadItem immediately after the reply is received.
          await addPassThrough(u)
        }

        if (!rules.enabled || !isTakeableUrl(url, rules)) {
          await ignoreUrl(url)
          sendResponse({ taken: false })
          return
        }

        const tab = sender.tab
        const cookie = await cookieHeaderFor(url, sender)
        const requestId = newRequestId()
        const reply = await callHost({
          type: 'download',
          requestId,
          handoffExpiresAt: Date.now() + HANDOFF_DEADLINE_MS,
          url,
          filename: message.filename || undefined,
          referer: sender.url || tab?.url,
          cookie: cookie || undefined,
          userAgent: navigator.userAgent
        })

        if (reply.ok && (reply.taken || reply.pending)) {
          sendResponse({ taken: Boolean(reply.taken), pending: Boolean(reply.pending), handoffId: reply.handoffId })
          return
        }

        if (!reply.ok) {
          const decision = await callHost({ type: 'handoffCancel', handoffId: requestId })
          if (decision.ok && decision.taken) {
            sendResponse({ taken: true })
            return
          }
        }

        // Let the page's own navigation happen instead; onCreated will see the
        // URL in passThrough and keep its hands off it.
        await ignoreUrl(url)
        sendResponse({ taken: false, error: reply.error })
        return
      }

      case 'draco:fallback-open-tab': {
        // A declined target=_blank link: give the page back its navigation.
        const url = typeof message.url === 'string' ? message.url : ''
        if (!/^https?:/i.test(url) || typeof chrome.tabs?.create !== 'function') {
          sendResponse({ ok: false })
          return
        }
        await addPassThrough(url)
        const tab = sender.tab
        try {
          await chrome.tabs.create({
            url,
            active: true,
            ...(typeof tab?.id === 'number' ? { openerTabId: tab.id } : {}),
            ...(typeof tab?.windowId === 'number' ? { windowId: tab.windowId } : {}),
            ...(typeof tab?.index === 'number' ? { index: tab.index + 1 } : {})
          })
          sendResponse({ ok: true })
        } catch {
          sendResponse({ ok: false })
        }
        return
      }

      case 'draco:handoff-status': {
        const reply = await callHost({
          type: message.expired ? 'handoffCancel' : 'handoffStatus',
          handoffId: message.handoffId
        })
        if (message.url && (message.expired || (reply.ok && !reply.pending && !reply.taken))) {
          await addPassThrough(message.url)
        }
        sendResponse(reply)
        return
      }

      case 'draco:send-url': {
        if (!(await stateForTab(messageTab)).active) {
          sendResponse({ ok: false, error: 'Draco is unavailable' })
          return
        }
        sendResponse(await sendUrls([message.url], message.referer))
        return
      }

      case 'draco:grab-page': {
        if (!(await stateForTab(messageTab)).active) {
          sendResponse({ ok: false, error: 'Draco is unavailable' })
          return
        }
        if (!messageTab?.id || !/^https?:\/\//i.test(messageTab.url ?? '')) {
          sendResponse({ ok: false, error: 'Open an HTTP(S) page to grab' })
          return
        }
        const [execResult] = await chrome.scripting.executeScript({
          target: { tabId: messageTab.id },
          func: () => ({
            url: location.href,
            title: document.title || '',
            html: '<!doctype html>\n' + document.documentElement.outerHTML
          })
        })
        const snapshot = execResult?.result
        if (!snapshot?.html || !snapshot?.url) {
          sendResponse({ ok: false, error: 'Could not read page HTML' })
          return
        }
        const cookie = await cookieHeaderFor(snapshot.url, { tab: messageTab })
        const reply = await callHost({
          type: 'grabPage',
          requestId: newRequestId(),
          pageUrl: snapshot.url,
          pageTitle: snapshot.title,
          html: snapshot.html,
          cookie,
          userAgent: navigator.userAgent
        })
        sendResponse(reply ?? { ok: false, error: 'No response from Draco' })
        return
      }

      case 'draco:status': {
        const state = await stateForTab(messageTab, true)
        sendResponse({ ok: state.running, ...state })
        return
      }

      default:
        sendResponse({ ok: false, error: 'unknown message' })
    }
  })().catch((err) => {
    console.error('Draco extension message failed:', err)
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
  })

  // Keeps the message channel open for the async work above.
  return true
})

function notify(message) {
  chrome.notifications
    ?.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icon.png'),
      title: 'Draco',
      message
    })
    .then((id) => {
      setTimeout(() => { void chrome.notifications.clear(id).catch(() => {}) }, 5000)
    })
    .catch?.(() => {})
}
