/**
 * What the command palette can find, and how it ranks it.
 *
 * It finds scene parts and catalog packages as well as commands. Otherwise, in a 300-part scene, finding
 * "that diverter" or placing a spur means the Scene tree's filter box or the Parts catalog's tabs,
 * both with the mouse. Where the rows come from is editor/paletteSources.ts.
 *
 * Pure and DOM-free so the ranking is testable. With ~30 commands, ~300 scene parts and ~40 catalog
 * packages in one list, the ranking decides whether results are usable. A plain subsequence filter
 * matches "Delete" for the query "dt" and buries an exact "Diverter", so
 * every result set past a two-letter query reads as noise.
 *
 * The scoring is simple and predictable, since people stop using a palette they cannot predict.
 * An exact label ranks first, then a prefix, then a word-start, then a contiguous run, then a
 * scattered subsequence. Within a tier, shorter labels come first. Kind only breaks ties (commands,
 * then scene parts, then catalog) and never boosts a score: typing a part's exact name
 * must not lose to a command that merely contains those letters.
 *
 * A leading prefix narrows the search to one kind of row (PALETTE_SCOPES): `>` commands, `@` scene parts, `#` the
 * tags scene parts are bound to. Plain text searches everything.
 */

/** where a row came from - drives the group chip, the tie-break, and what activating it does */
export type PaletteKind = 'command' | 'part' | 'catalog'

export interface PaletteItem {
  /** stable React key; unique across kinds */
  readonly key: string
  readonly kind: PaletteKind
  /** the chip on the left: a command's group, or 'Scene' / 'Parts' */
  readonly group: string
  readonly label: string
  /** the English label when the shown one is translated, so the name in the docs and tutorials still finds the row */
  readonly alias?: string
  /** other words that find the row (Command.findBy, a scene part's type) */
  readonly findBy?: readonly string[]
  /** the PLC tags a scene part is bound to: they find the row, and only they answer the `#` scope */
  readonly tags?: readonly string[]
  /** right-hand column: a chord for a command, a part type for a scene row */
  readonly detail?: string
  /** greyed and unselectable (a command whose enablement says no) */
  readonly disabled?: boolean
  /** why it is greyed, when the command can explain itself (Command.disabledReason) - shown as a tooltip */
  readonly reason?: string
  /** what activating it targets - a command id, a part id, or a package/type to place */
  readonly target: PaletteTarget
}

export type PaletteTarget =
  | { readonly kind: 'command'; readonly id: string }
  | { readonly kind: 'part'; readonly id: string }
  | { readonly kind: 'catalog'; readonly type: string; readonly packageId?: string }

/** A prefix that narrows the palette to one kind of row. `tagsOnly` matches a row's tags and nothing else. */
export interface PaletteScope {
  readonly prefix: string
  readonly kind: PaletteKind
  readonly tagsOnly?: boolean
}

export const PALETTE_SCOPES: readonly PaletteScope[] = [
  { prefix: '>', kind: 'command' },
  { prefix: '@', kind: 'part' },
  { prefix: '#', kind: 'part', tagsOnly: true },
]

/** a scoped list shows one kind, so it may hold more of it than the mixed list's per-kind cap */
const SCOPED_CAP = 50

/** the scope a query's first character asks for, and the text searched after it */
export function parsePaletteQuery(query: string): { scope: PaletteScope | null; text: string } {
  const s = query.trimStart()
  const scope = PALETTE_SCOPES.find((sc) => s.startsWith(sc.prefix)) ?? null
  return { scope, text: (scope ? s.slice(scope.prefix.length) : s).trim() }
}

/** the English source as a row's alias, only when it differs from what the row shows */
export function englishAlias(shown: string, english: string | undefined): string | undefined {
  return english === undefined || english === shown ? undefined : english
}

/** Bigger is better. Null means no match at all. */
export function scoreMatch(haystack: string, needle: string): number | null {
  if (needle === '') return 0
  const hay = haystack.toLowerCase()
  const q = needle.toLowerCase()
  if (hay === q) return 1000
  if (hay.startsWith(q)) return 900
  // a word start: "sp" finds "Curved Spur", which a plain startsWith misses
  for (let i = 1; i < hay.length; i++) {
    const prev = hay.charCodeAt(i - 1)
    const isBoundary = prev === 32 || prev === 45 || prev === 46 || prev === 95 // space - . _
    if (isBoundary && hay.startsWith(q, i)) return 800
  }
  if (hay.includes(q)) return 700
  // scattered subsequence, always scored beneath a contiguous hit
  let i = 0
  let spread = 0
  for (const ch of q) {
    const at = hay.indexOf(ch, i)
    if (at < 0) return null
    spread += at - i
    i = at + 1
  }
  // a tighter scatter is a better guess than a wide one ("dt" over "Delete" scores worse than over "Duplicate")
  return Math.max(1, 500 - spread)
}

/**
 * The best of `words` for `q`, one point under the label's tier like the alias, and the word. A scattered match
 * does not count: the words are short ("S7", "ADS"), and two stray letters would put the row in unrelated results.
 */
function bestWord(words: readonly string[], q: string): { score: number; word: string } | null {
  let best: { score: number; word: string } | null = null
  for (const word of words) {
    const score = scoreMatch(word, q)
    if (score !== null && score >= 700 && (best === null || score - 1 > best.score)) best = { score: score - 1, word }
  }
  return best
}

function extraWords(item: PaletteItem): readonly string[] {
  if (item.tags === undefined) return item.findBy ?? []
  return item.findBy === undefined ? item.tags : [...item.findBy, ...item.tags]
}

/** a row's score for the text `q` under `scope`, or -1 when it does not match */
function scoreItem(item: PaletteItem, q: string, scope: PaletteScope | null): number {
  if (scope?.tagsOnly) return bestWord(item.tags ?? [], q)?.score ?? -1
  return Math.max(
    scoreMatch(item.label, q) ?? -1,
    // the group is searchable too, so "view problems" finds the View command
    (scoreMatch(`${item.group} ${item.label}`, q) ?? -1) - 50,
    // one point under the shown label's tier: an equal hit on the shown text wins the tie
    item.alias === undefined ? -1 : (scoreMatch(item.alias, q) ?? 0) - 1,
    bestWord(extraWords(item), q)?.score ?? -1,
  )
}

/**
 * The extra word that found `item`, when it ranks the row above its label: a scene part found by one of its tags
 * shows that tag, so the person sees why a part named "Merge A" answered "UL21_15". Under `#` it is always the tag.
 */
export function matchedWord(item: PaletteItem, query: string): string | undefined {
  const { scope, text: q } = parsePaletteQuery(query)
  if (q === '') return undefined
  if (scope?.tagsOnly) return bestWord(item.tags ?? [], q)?.word
  const hit = bestWord(extraWords(item), q)
  return hit !== null && hit.score > (scoreMatch(item.label, q) ?? -1) ? hit.word : undefined
}

/** later tiers lose ties - see the header: kind is a tie-break, never a boost */
const KIND_RANK: Record<PaletteKind, number> = { command: 0, part: 1, catalog: 2 }

/** at most `cap` rows of each kind but commands, which are a small fixed list */
function capKinds(rows: readonly PaletteItem[], cap: number): PaletteItem[] {
  const kept: PaletteItem[] = []
  const used: Record<string, number> = {}
  for (const item of rows) {
    if (item.kind !== 'command') {
      const n = used[item.kind] ?? 0
      if (n >= cap) continue
      used[item.kind] = n + 1
    }
    kept.push(item)
  }
  return kept
}

/**
 * Rank and cut. `perKindCap` keeps one populous kind from crowding the others out: a scene with 300
 * parts would otherwise fill every visible row with parts on a one-letter query and hide the
 * commands entirely. A scoped query shows one kind and allows more of it.
 *
 * An empty query lists the `recent` keys first, newest first, then the commands. Scene parts and catalog packages
 * appear there only when recent: the first eight parts in scene order are noise before anything is typed. A scope
 * with no text lists its own rows, recent first.
 */
export function rankPaletteItems(items: readonly PaletteItem[], query: string, perKindCap = 8, recent: readonly string[] = []): PaletteItem[] {
  const { scope, text: q } = parsePaletteQuery(query)
  const pool = scope ? items.filter((i) => i.kind === scope.kind && (!scope.tagsOnly || (i.tags?.length ?? 0) > 0)) : items
  const cap = scope ? SCOPED_CAP : perKindCap
  if (q === '') {
    const byKey = new Map(pool.map((i) => [i.key, i]))
    const first = recent.map((k) => byKey.get(k)).filter((i): i is PaletteItem => i !== undefined)
    const shown = new Set(first.map((i) => i.key))
    const rest = pool.filter((i) => (scope !== null || i.kind === 'command') && !shown.has(i.key))
    return capKinds([...first, ...rest], cap)
  }
  const scored: { item: PaletteItem; score: number }[] = []
  for (const item of pool) {
    const score = scoreItem(item, q, scope)
    if (score >= 0) scored.push({ item, score })
  }
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score
    if (a.item.kind !== b.item.kind) return KIND_RANK[a.item.kind] - KIND_RANK[b.item.kind]
    if (a.item.label.length !== b.item.label.length) return a.item.label.length - b.item.label.length
    return a.item.label.localeCompare(b.item.label)
  })
  // A disabled command stays visible and greyed. "Stop is there but not available right now"
  // answers a question that an absent row leaves open.
  return capKinds(
    scored.map((s) => s.item),
    cap,
  )
}
