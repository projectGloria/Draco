import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/**
 * A right-click menu. Positioned at the cursor and then nudged back inside the
 * window - a menu opened near the bottom edge that runs off screen is worse
 * than no menu at all.
 */

export interface MenuItem {
  /** A separator when omitted. */
  label?: string
  icon?: React.ReactNode
  onClick?(): void
  disabled?: boolean
  danger?: boolean
  /** Renders a checkmark column, for toggles like column visibility. */
  checked?: boolean
}

export interface MenuPosition {
  x: number
  y: number
}

export default function ContextMenu({
  at,
  items,
  onClose
}: {
  at: MenuPosition
  items: MenuItem[]
  onClose(): void
}): React.ReactElement {
  const menu = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<MenuPosition>(at)

  useLayoutEffect(() => {
    const el = menu.current
    if (!el) return

    const { width, height } = el.getBoundingClientRect()
    const margin = 6
    setPos({
      x: Math.max(margin, Math.min(at.x, window.innerWidth - width - margin)),
      y: Math.max(margin, Math.min(at.y, window.innerHeight - height - margin))
    })
  }, [at])

  useEffect(() => {
    const close = (): void => onClose()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // Capture phase on the window: the menu must win Escape over whatever is
      // underneath it - a dialog it was opened from, or the table's
      // clear-selection handler - and none of them may also act on the key.
      event.stopPropagation()
      onClose()
    }

    // `mousedown` rather than `click`, so the menu is gone before the press
    // underneath it starts a selection.
    window.addEventListener('mousedown', close)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [onClose])

  const hasLeading = items.some((item) => item.icon !== undefined || item.checked !== undefined)

  return createPortal(
    <div
      ref={menu}
      onMouseDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      className="fixed z-[95] min-w-[200px] max-h-[calc(100vh-12px)] overflow-y-auto py-1 rounded-lg bg-raised border border-line-strong
                 shadow-[0_18px_50px_rgba(0,0,0,0.6)] fade-up"
      style={{ left: pos.x, top: pos.y }}
    >
      {items.map((item, index) =>
        item.label === undefined ? (
          <div key={index} className="h-px my-1 bg-line" />
        ) : (
          <button
            key={index}
            disabled={item.disabled}
            onClick={() => {
              item.onClick?.()
              onClose()
            }}
            className={
              'w-full flex items-center gap-2.5 px-3 py-[5.5px] text-left text-[12.5px] transition-colors ' +
              'disabled:opacity-35 disabled:cursor-not-allowed ' +
              (item.danger
                ? 'text-err enabled:hover:bg-[rgba(248,113,113,0.12)]'
                : 'text-muted enabled:hover:text-ink enabled:hover:bg-white/[0.07]')
            }
          >
            {hasLeading && (
              <span className="w-4 h-4 shrink-0 flex items-center justify-center">
                {item.checked === true ? (
                  <span style={{ color: 'var(--accent)' }}>✓</span>
                ) : (
                  item.icon ?? null
                )}
              </span>
            )}
            <span className="truncate">{item.label}</span>
          </button>
        )
      )}
    </div>,
    document.body
  )
}
