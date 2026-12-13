/**
 * The palette rows chosen last, newest first, for the palette's empty query. Kept for the window's session only: a
 * scene part's key names a part id, which means nothing in the next project.
 */

const LIMIT = 6
const keys: string[] = []

/** the remembered row keys, newest first */
export function recentPaletteKeys(): readonly string[] {
  return keys
}

/** remember that the row `key` was chosen */
export function notePaletteUse(key: string): void {
  const at = keys.indexOf(key)
  if (at >= 0) keys.splice(at, 1)
  keys.unshift(key)
  if (keys.length > LIMIT) keys.length = LIMIT
}
