// Search-and-run over the command registry (editor/commands.ts), the open scene, and the parts
// catalog. Ctrl+Shift+P, or View → Command Palette… in the desktop menu.
//
// The browser has no menu bar. Without this, Select All Parts and Reset Panel Layout have no path on
// the web (they are desktop menu items), and the rest of the registry needs its chord. One overlay
// covers every command on both surfaces, and it renders the same list the menu does, so the two
// can't disagree.
//
// It also finds things, not just actions (VS Code's Ctrl+P, Blender's F3): a part in the scene, which
// it selects and frames, and a catalog part, which it starts placing. Otherwise both need the mouse
// (the Scene tree's filter box, the catalog's tabs). The rows and what choosing one does are in
// editor/paletteSources.ts, the ranking in editor/paletteItems.ts; this component only renders and dispatches.

import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { dialogHost } from '../dialogHost'
import { groupLabel } from '../commands'
import { matchedWord, rankPaletteItems, type PaletteItem } from '../paletteItems'
import { notePaletteUse, recentPaletteKeys } from '../paletteRecents'
import { PALETTE_SOURCES, paletteSourceOf, type PaletteContext, type PaletteSource } from '../paletteSources'
import type { EditorController } from '../controller'
import type { EditorState, EditorStore } from '../store/store'
import { defineMessages, t } from '../../core/i18n'

const M = defineMessages('palette', {
  groupScene: 'Scene',
  groupParts: 'Parts',
  title: 'Command palette',
  placeholder: 'Search commands, scene parts, catalog…',
  search: 'Search commands, scene parts and the catalog',
  scopes: 'Type > for commands, @ for scene parts, # for tags',
  empty: 'Nothing matches',
})

/** the chip text: a command's group heading, or the palette's own name for the scene and catalog rows */
function groupChip(item: PaletteItem): string {
  if (item.kind === 'part') return t(M.groupScene)
  if (item.kind === 'catalog') return t(M.groupParts)
  return groupLabel(item.group)
}

/** each source's last inputs and rows, and the list they made, for one open palette */
interface RowCache {
  readonly bySource: Map<PaletteSource, { inputs: readonly unknown[]; rows: PaletteItem[] }>
  all: PaletteItem[]
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/**
 * Every source's rows as one list. A source is rebuilt only when its inputs change, not per keystroke or per
 * unrelated state change: a 300-part scene would otherwise re-derive its labels and tags on every character, and
 * on every value update while a run plays. The list is the same array while no source changed, so the ranking
 * memo holds.
 */
function paletteRows(cache: RowCache, ctx: PaletteContext): PaletteItem[] {
  let changed = cache.all.length === 0
  for (const source of PALETTE_SOURCES) {
    const inputs = source.inputs(ctx.state)
    const last = cache.bySource.get(source)
    if (last && sameInputs(last.inputs, inputs)) continue
    cache.bySource.set(source, { inputs, rows: source.rows(ctx) })
    changed = true
  }
  if (changed) cache.all = PALETTE_SOURCES.flatMap((s) => cache.bySource.get(s)?.rows ?? [])
  return cache.all
}

interface CommandPaletteProps {
  store: EditorStore
  state: EditorState
  controller: EditorController | null
  onClose(): void
}

export function CommandPalette({ store, state, controller, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  // decided once, as it opens: focus moves into the palette, and must not move the palette with it
  const [host] = useState(dialogHost)
  // per open palette, so a command's enablement is read fresh each time it opens
  const [cache] = useState<RowCache>(() => ({ bySource: new Map(), all: [] }))

  const items = paletteRows(cache, { store, state, controller })
  const hits = useMemo(() => rankPaletteItems(items, query, 8, recentPaletteKeys()), [items, query])

  useEffect(() => setActive(0), [query])

  // keep the highlighted row in view while arrowing through a long list
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const choose = (item: PaletteItem) => {
    if (item.disabled) return
    notePaletteUse(item.key)
    onClose()
    paletteSourceOf(item.kind)?.choose(item.target, { store, state: store.getState(), controller })
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') return onClose()
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : hits.length - 1
      setActive((i) => (hits.length ? (i + step) % hits.length : 0))
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const item = hits[active]
      if (item) choose(item)
    }
  }

  // mounted in the window the chord was pressed in: with a panel popped out, that is the popup
  return createPortal(
    <div className="palette-backdrop" onPointerDown={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-label={t(M.title)}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <input
          className="palette-input"
          autoFocus
          placeholder={t(M.placeholder)}
          value={query}
          aria-label={t(M.search)}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query === '' && <div className="palette-hint">{t(M.scopes)}</div>}
        <div className="palette-list" ref={listRef} role="listbox">
          {hits.map((item, i) => {
            const detail = matchedWord(item, query) ?? item.detail
            return (
              <button
                key={item.key}
                type="button"
                role="option"
                aria-selected={i === active}
                data-active={i === active}
                data-kind={item.kind}
                className={`palette-item${i === active ? ' active' : ''}`}
                disabled={item.disabled}
                title={item.reason}
                onPointerEnter={() => setActive(i)}
                onClick={() => choose(item)}
              >
                <span className="palette-group">{groupChip(item)}</span>
                <span className="palette-label">{item.label}</span>
                {detail && <span className="palette-chord">{detail}</span>}
              </button>
            )
          })}
          {hits.length === 0 && <div className="palette-empty">{t(M.empty)}</div>}
        </div>
      </div>
    </div>,
    host,
  )
}
