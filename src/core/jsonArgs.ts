// JSON given on a command line, and the one way a shell spoils it without a word: `npm run` on Windows goes through
// cmd.exe, which ends the command at a line break inside an argument and passes nothing after it. The program then
// gets the first line of the JSON. That text is the start of a JSON value that stops before its brackets or its
// string close, which is what `jsonEndsEarly` tells, so a CLI can say to pass the JSON from a file instead of
// reporting a parse error at the last character. No imports: scripts load this file with node's own type stripping.

/**
 * Whether `text` is the start of a JSON value that stops before it is closed: an array or object whose closing
 * bracket never comes, or a string whose closing quote never comes. False for text that is complete, and for text
 * that goes wrong before its end (a closing bracket that matches nothing, a stray character after the value).
 */
export function jsonEndsEarly(text: string): boolean {
  const t = text.trim()
  if (t === '' || !'[{"'.includes(t[0]!)) return false
  const open: string[] = []
  let inString = false
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    else if (c === '[' || c === '{') open.push(c)
    else if (c === ']' || c === '}') {
      if (open.pop() !== (c === ']' ? '[' : '{')) return false
      if (open.length === 0) return false // the value closed here: anything after it is another mistake
    }
  }
  return inString || open.length > 0
}

/** What to say when `flag`'s JSON ends early: what arrived, and the form that survives a shell (`fileForm`, the flag
 *  that reads the text from a file, when the CLI has one). */
export function jsonEndsEarlyMessage(flag: string, text: string, fileForm?: string): string {
  const t = text.trim()
  const shown = t.length > 60 ? `${t.slice(0, 57)}...` : t
  return (
    `${flag} ends before its JSON does (it got ${JSON.stringify(shown)}, ${t.length} characters). A line break inside an argument ends ` +
    `it on the way: \`npm run\` on Windows passes nothing after one. Put the JSON on one line${fileForm ? `, or in a file and give ${fileForm}` : ''}`
  )
}
