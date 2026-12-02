import { useEffect, useRef, useState } from 'react'
import { resolveInstagramInput, resolveXInput, resolveYouTubeInput, type PlatformId } from '@shared/platform'
import { looksLikeUrl } from '../lib/format'
import { reportError } from '../store/toasts'
import { useT } from '../i18n'
import Dialog, { GhostButton, PrimaryButton } from './Dialog'
import { InstagramIcon, TorrentIcon, XIcon, YouTubeIcon } from './Icons'

export type AddUrlMode = 'url' | PlatformId

/**
 * IDM's "Add URL" box. One URL per line, so pasting a list from somewhere else
 * does the obvious thing instead of failing validation on the whole blob.
 * Also supports quick Instagram, Twitter, and YouTube handle/link entry so
 * downloads can start without launching a browser.
 */
export default function AddUrlDialog({
  initialMode = 'url',
  onSubmit,
  onClose
}: {
  initialMode?: AddUrlMode
  onSubmit(urls: string[]): void
  onClose(): void
}): React.ReactElement {
  const t = useT()
  const [mode, setMode] = useState<AddUrlMode>(initialMode)
  const [text, setText] = useState('')
  const [socialInput, setSocialInput] = useState('')
  const [choosing, setChoosing] = useState(false)
  const urlRef = useRef<HTMLTextAreaElement>(null)
  const socialRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const target = mode === 'url' ? urlRef.current : socialRef.current
    target?.focus()
  }, [mode])

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const validUrls = lines.filter(looksLikeUrl)
  const invalidUrls = lines.length - validUrls.length

  const resolvedSocial =
    mode === 'instagram'
      ? resolveInstagramInput(socialInput)
      : mode === 'x'
        ? resolveXInput(socialInput)
        : mode === 'youtube'
          ? resolveYouTubeInput(socialInput)
          : null

  const canSubmit = mode === 'url' ? validUrls.length > 0 : resolvedSocial !== null

  const submit = (): void => {
    if (mode === 'url') {
      if (validUrls.length === 0) return
      onSubmit(validUrls)
      onClose()
      return
    }
    if (!resolvedSocial) return
    onSubmit([resolvedSocial])
    onClose()
  }

  const toggleMode = (next: PlatformId): void => {
    setSocialInput('')
    setMode((current) => (current === next ? 'url' : next))
  }

  const socialPrompt =
    mode === 'instagram'
      ? t('addInstagramPrompt')
      : mode === 'x'
        ? t('addXPrompt')
        : t('addYouTubePrompt')
  const socialPlaceholder =
    mode === 'instagram'
      ? t('addInstagramPlaceholder')
      : mode === 'x'
        ? t('addXPlaceholder')
        : t('addYouTubePlaceholder')
  const socialInvalid =
    mode === 'instagram'
      ? t('addInstagramInvalid')
      : mode === 'x'
        ? t('addXInvalid')
        : t('addYouTubeInvalid')

  return (
    <Dialog
      title={t('addDownloadTitle')}
      subtitle={t('addDownloadSubtitle')}
      width={620}
      onClose={onClose}
      footer={
        <>
          {/* Double-clicking a torrent is the usual way in; this is the way in
              when Windows has some other client registered for the type. */}
          <GhostButton
            onClick={() => {
              setChoosing(true)
              void window.api
                .chooseTorrentFile()
                .then((magnetUri) => {
                  if (!magnetUri) return
                  onSubmit([magnetUri])
                  onClose()
                })
                .catch((err) => reportError(t('openTorrentFailed'), err))
                .finally(() => setChoosing(false))
            }}
            disabled={choosing}
          >
            <span className="inline-flex items-center gap-1.5">
              <TorrentIcon />
              {choosing ? t('opening') : t('torrentFile')}
            </span>
          </GhostButton>

          <button
            type="button"
            onClick={() => toggleMode('youtube')}
            className={
              'h-8 px-2.5 rounded-lg text-[12px] font-medium border transition-colors inline-flex items-center gap-1.5 ' +
              (mode === 'youtube'
                ? 'text-ink border-[var(--accent-line)]'
                : 'text-muted border-transparent hover:text-ink hover:bg-white/[0.06]')
            }
            style={mode === 'youtube' ? { background: 'var(--accent-soft)' } : undefined}
          >
            <YouTubeIcon className="w-3.5 h-3.5" />
            YouTube
          </button>

          <button
            type="button"
            onClick={() => toggleMode('instagram')}
            className={
              'h-8 px-2.5 rounded-lg text-[12px] font-medium border transition-colors inline-flex items-center gap-1.5 ' +
              (mode === 'instagram'
                ? 'text-ink border-[var(--accent-line)]'
                : 'text-muted border-transparent hover:text-ink hover:bg-white/[0.06]')
            }
            style={mode === 'instagram' ? { background: 'var(--accent-soft)' } : undefined}
          >
            <InstagramIcon className="w-3.5 h-3.5" />
            Instagram
          </button>

          <button
            type="button"
            onClick={() => toggleMode('x')}
            className={
              'h-8 px-2.5 rounded-lg text-[12px] font-medium border transition-colors inline-flex items-center gap-1.5 ' +
              (mode === 'x'
                ? 'text-ink border-[var(--accent-line)]'
                : 'text-muted border-transparent hover:text-ink hover:bg-white/[0.06]')
            }
            style={mode === 'x' ? { background: 'var(--accent-soft)' } : undefined}
          >
            <XIcon className="w-3.5 h-3.5" />
            Twitter
          </button>

          <span className="flex-1" />
          <GhostButton onClick={onClose}>{t('cancel')}</GhostButton>
          <PrimaryButton onClick={submit} disabled={!canSubmit}>
            {mode === 'url' && validUrls.length > 1
              ? t('addCountDownloads', { count: validUrls.length })
              : t('continue')}
          </PrimaryButton>
        </>
      }
    >
      {mode === 'url' ? (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <label className="label">{t('address')}</label>
          <textarea
            ref={urlRef}
            autoFocus
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              // Enter or Ctrl+Enter submits when a valid URL is entered; Shift+Enter inserts a newline.
              if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
                if (canSubmit) {
                  event.preventDefault()
                  submit()
                }
              }
            }}
            rows={5}
            spellCheck={false}
            placeholder={t('addressPlaceholder')}
            className="field font-mono text-[12px] leading-relaxed resize-none"
          />

          <div className="mt-2 h-4 text-[11.5px]">
            {invalidUrls > 0 ? (
              <span className="text-warn">
                {t('linesSkipped', { count: invalidUrls })}
              </span>
            ) : validUrls.length > 1 ? (
              <span className="text-faint">
                {t('willBeAddedByCategory', { count: validUrls.length })}
              </span>
            ) : (
              <span className="text-faint">{t('ctrlEnterHint')}</span>
            )}
          </div>
        </form>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <div className="flex items-center justify-between mb-1">
            <label className="label !mb-0 flex items-center gap-1.5">
              {mode === 'instagram' ? (
                <InstagramIcon className="w-3.5 h-3.5" />
              ) : mode === 'x' ? (
                <XIcon className="w-3.5 h-3.5" />
              ) : (
                <YouTubeIcon className="w-3.5 h-3.5" />
              )}
              {socialPrompt}
            </label>
            <button
              type="button"
              onClick={() => setMode('url')}
              className="text-[11px] text-faint hover:text-ink transition-colors"
            >
              {t('backToUrls')}
            </button>
          </div>

          <input
            ref={socialRef}
            autoFocus
            value={socialInput}
            onChange={(event) => setSocialInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                submit()
              }
            }}
            spellCheck={false}
            placeholder={socialPlaceholder}
            className="field font-mono text-[12px]"
          />

          <div className="mt-2 h-4 text-[11.5px] truncate">
            {resolvedSocial ? (
              <span className="text-faint font-mono">{resolvedSocial}</span>
            ) : socialInput.trim().length > 0 ? (
              <span className="text-warn">{socialInvalid}</span>
            ) : (
              <span className="text-faint">{socialInvalid}</span>
            )}
          </div>
        </form>
      )}
    </Dialog>
  )
}
