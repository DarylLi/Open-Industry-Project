/**
 * Where the command palette's rows come from, and what choosing one does. A new kind of thing to find is one entry
 * in PALETTE_SOURCES (and a kind, plus a scope if it gets a prefix, in paletteItems.ts); the palette component
 * only renders and dispatches.
 */

import { partDisplayNames, partTypeName } from '../core/parts/partDisplayName'
import { tagUses } from '../core/parts/partDuplicate'
import { PART_DEFS } from '../core/types'
import { commandChord, commandDisabledReason, commandEnabled, runCommand, visibleCommands } from './commands'
import { DESKTOP_SHELL } from './desktop/desktopMenuBridge'
import { englishAlias, type PaletteItem, type PaletteKind, type PaletteTarget } from './paletteItems'
import type { EditorController } from './controller'
import type { EditorState, EditorStore } from './store/store'
import { defineMessages, messageSource, t } from '../core/i18n'

const M = defineMessages('palette', {
  place: 'place',
})

export interface PaletteContext {
  readonly store: EditorStore
  readonly state: EditorState
  readonly controller: EditorController | null
}

export interface PaletteSource {
  readonly kind: PaletteKind
  /** the state the rows are built from: the palette rebuilds a source's rows only when one of these changes */
  inputs(state: EditorState): readonly unknown[]
  rows(ctx: PaletteContext): PaletteItem[]
  /** act on a chosen row of this source; the palette has already closed */
  choose(target: PaletteTarget, ctx: PaletteContext): void
}

const commandSource: PaletteSource = {
  kind: 'command',
  // enablement reads the run and the selection's scene; the palette mounts fresh on every open
  inputs: (s) => [s.scene.parts, s.running, s.readOnly],
  rows: () =>
    visibleCommands({ shell: DESKTOP_SHELL }).map((cmd) => ({
      key: `cmd:${cmd.id}`,
      kind: 'command',
      group: cmd.group,
      label: cmd.label,
      // the English label (commands.ts localizeCommand registers it under this id) still finds a translated command
      alias: englishAlias(cmd.label, messageSource(`command.${cmd.id}.label`)),
      findBy: cmd.findBy,
      // in the shortcuts panel's notation (⌘ on a Mac), and the chord this surface binds (F5 is the menu's)
      detail: commandChord(cmd),
      disabled: !commandEnabled(cmd.id),
      // why it is greyed, when the command can say (e.g. no folder picker on Safari/Firefox)
      reason: commandDisabledReason(cmd.id) ?? undefined,
      target: { kind: 'command', id: cmd.id },
    })),
  choose: (target) => {
    if (target.kind === 'command') runCommand(target.id)
  },
}

const partSource: PaletteSource = {
  kind: 'part',
  inputs: (s) => [s.scene.parts],
  rows: ({ state }) => {
    // Part labels are not unique. `partDisplayName` numbers unnamed parts among their siblings, which
    // is right in the tree (you can see the parent) and ambiguous in a flat list: the demo has seven
    // parts called "Box 15", one per pallet stack. So each row carries where it lives, the way VS
    // Code's Quick Open disambiguates same-named files by folder.
    const byId = new Map(state.scene.parts.map((p) => [p.id, p]))
    // the tree's own labels, in one pass: the single-part form scans the scene per call
    const names = partDisplayNames(state.scene.parts)
    return state.scene.parts.map((part) => {
      const parent = part.parent ? byId.get(part.parent) : undefined
      const typeName = partTypeName(part)
      return {
        key: `part:${part.id}`,
        kind: 'part',
        group: 'Scene', // identity: the palette renders the heading
        label: names.get(part.id) ?? typeName,
        detail: parent ? (names.get(parent.id) ?? partTypeName(parent)) : typeName,
        // a renamed diverter is still found by "diverter", and a device by the tag a controls engineer knows it by
        findBy: [typeName],
        tags: tagUses(part).map((u) => u.tag),
        target: { kind: 'part', id: part.id },
      }
    })
  },
  choose: (target, { store, controller }) => {
    if (target.kind !== 'part') return
    // still there? the list is a snapshot, and a delete can land between render and Enter
    if (!store.getState().scene.parts.some((p) => p.id === target.id)) return
    store.selectMany([target.id])
    controller?.view.focusOn([target.id])
  },
}

const catalogSource: PaletteSource = {
  kind: 'catalog',
  inputs: (s) => [s.bundledPackages, s.userPackages, s.readOnly, s.running],
  rows: ({ state }) => {
    // Placing is an edit, so the catalog rows are offered only where an edit is legal; otherwise a
    // view-only visitor gets rows that silently do nothing.
    if (state.readOnly || state.running) return []
    const out: PaletteItem[] = []
    for (const [type, def] of Object.entries(PART_DEFS)) {
      if (def.noCatalog) continue
      out.push({ key: `cat:${type}`, kind: 'catalog', group: 'Parts', label: def.label, detail: t(M.place), target: { kind: 'catalog', type } })
    }
    for (const pkg of [...state.bundledPackages, ...state.userPackages]) {
      out.push({
        key: `cat:pkg:${pkg.id}`,
        kind: 'catalog',
        group: 'Parts',
        label: pkg.name,
        detail: t(M.place),
        target: { kind: 'catalog', type: 'part', packageId: pkg.id },
      })
    }
    return out
  },
  choose: (target, { controller }) => {
    if (target.kind !== 'catalog' || !controller) return
    // Enter click-to-place from the viewport centre, exactly as the catalog card's own keyboard activation does
    // (Catalog.tsx keyboardPlace): the part then follows the cursor until it is clicked down, so the palette never
    // drops geometry somewhere the user did not look.
    const rect = controller.container.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    controller.beginCatalogPlace(target.type as Parameters<EditorController['beginCatalogPlace']>[0], cx, cy, target.packageId)
    controller.endCatalogPlace(cx, cy, false)
  },
}

export const PALETTE_SOURCES: readonly PaletteSource[] = [commandSource, partSource, catalogSource]

export function paletteSourceOf(kind: PaletteKind): PaletteSource | undefined {
  return PALETTE_SOURCES.find((s) => s.kind === kind)
}
