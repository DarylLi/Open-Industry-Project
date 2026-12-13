// What the Watch dock's add box suggests: the names that fit the one being typed, which is the text after the last
// separator, since the box takes several names at once. A running program's table can hold half a million values, so
// the names are lower-cased once when the box opens and each keystroke is one pass that keeps only what it shows.

/** The names the box can suggest, with what one keystroke's pass compares. Built once per opening of the box. */
export interface WatchNameIndex {
  readonly names: readonly string[]
  readonly lower: readonly string[]
  /** each name's last segment, lower-cased: what follows its last `.`, so `mot` finds `Sorter.Motor` */
  readonly last: readonly string[]
}

/** An index of `lists`, each name once (IEC names ignore case), in the order first given. */
export function watchNameIndex(...lists: readonly (readonly string[])[]): WatchNameIndex {
  const names: string[] = []
  const lower: string[] = []
  const last: string[] = []
  const seen = new Set<string>()
  for (const list of lists)
    for (const name of list) {
      const l = name.toLowerCase()
      if (seen.has(l)) continue
      seen.add(l)
      names.push(name)
      lower.push(l)
      last.push(l.slice(l.lastIndexOf('.') + 1))
    }
  return { names, lower, last }
}

/** The part of the box's text being typed: what follows the last separator, and the text before it. */
export function typedSegment(text: string): { head: string; query: string } {
  const m = /[\s,;]+(?=[^\s,;]*$)/.exec(text)
  if (!m) return { head: '', query: text }
  const cut = m.index + m[0].length
  return { head: text.slice(0, cut), query: text.slice(cut) }
}

/** The box's text with the name being typed replaced by `name`. */
export function completeSegment(text: string, name: string): string {
  return typedSegment(text).head + name
}

/** How many of one rank a pass keeps before it only counts: a one-letter query on a large table fits most of it. */
const KEEP_PER_RANK = 400

/**
 * The names that fit `query`, best first, at most `limit`, and how many more fit. Ranked as the Inspector's tag field
 * ranks (tagSuggest.ts rankTagNames): the name itself, then a last segment that starts with it, then a name that
 * starts with it, then a last segment that contains it, then any name that contains it; shorter first within each.
 * Nothing typed lists the names that are not members of another, in the index's order. `skip` holds upper-cased
 * names already watched or typed, which are left out.
 */
export function suggestWatchNames(index: WatchNameIndex, query: string, skip: ReadonlySet<string>, limit: number): { shown: string[]; more: number } {
  const q = query.trim().toLowerCase()
  const { names, lower, last } = index
  if (q === '') {
    const shown: string[] = []
    let fits = 0
    for (let i = 0; i < names.length; i++) {
      const n = lower[i]!
      if (n.includes('.') || n.includes('[') || skip.has(names[i]!.toUpperCase())) continue
      if (shown.length < limit) shown.push(names[i]!)
      fits++
    }
    return { shown, more: fits - shown.length }
  }
  const ranks: number[][] = [[], [], [], [], []]
  let fits = 0
  for (let i = 0; i < names.length; i++) {
    const n = lower[i]!
    if (!n.includes(q)) continue
    const l = last[i]!
    const rank = n === q ? 0 : l.startsWith(q) ? 1 : n.startsWith(q) ? 2 : l.includes(q) ? 3 : 4
    if (skip.has(names[i]!.toUpperCase())) continue
    fits++
    const bucket = ranks[rank]!
    if (bucket.length < KEEP_PER_RANK) bucket.push(i)
  }
  const shown: string[] = []
  for (const bucket of ranks) {
    if (shown.length >= limit) break
    bucket.sort((a, b) => names[a]!.length - names[b]!.length || names[a]!.localeCompare(names[b]!))
    for (const i of bucket) {
      if (shown.length >= limit) break
      shown.push(names[i]!)
    }
  }
  return { shown, more: fits - shown.length }
}
