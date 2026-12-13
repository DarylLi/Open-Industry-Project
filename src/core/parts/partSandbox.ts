// Is part code sandboxed in this realm? True once core/realmLockdown.ts has locked the realm down (the page and the
// sim worker do it first thing), so core/parts/partScript.ts compiles part code inside an SES Compartment. Free
// of imports: partScript reaches every host (CLIs, tests, the part SDK build), and none of them should pull
// in the SES shim just to ask. docs/part-sandbox.md.

/** What a worker answers when the page confines part code and it cannot: a room opens on the page's word, so the
 *  worker must not run its code unconfined. */
export const NO_SANDBOX = 'the part sandbox could not start in this worker, so no part code runs in it'

/** Can part code run sandboxed here: the realm is locked down and Compartments exist? */
export function partSandboxActive(): boolean {
  return Object.isFrozen(Array.prototype) && typeof (globalThis as { Compartment?: unknown }).Compartment === 'function'
}

let unconfinedInNode = false

/** Let part code compile unsandboxed in Node, or not. Only the `unit-unlocked` test project allows it
 *  (core/unlocked.testSetup.ts), for specs of a host without the sandbox. */
export function allowUnconfinedPartsInNode(allow = true): void {
  unconfinedInNode = allow
}

/** Why part code may not compile unsandboxed here, or null when it may. A browser whose lockdown failed may still run
 *  it, since the page's own sandbox holds it and no shared project opens there. Node has no such sandbox: unconfined
 *  part code there reaches the file system, the network and child processes, so a CLI locks the realm down first
 *  (scripts/lib/cliLockdown.mjs). */
export function unconfinedRefusal(): string | null {
  const node = (globalThis as { process?: { versions?: { node?: unknown } } }).process?.versions?.node
  if (typeof node !== 'string' || unconfinedInNode) return null
  return 'part code may not run unsandboxed in Node: lock the realm down before building a part (scripts/lib/cliLockdown.mjs)'
}
