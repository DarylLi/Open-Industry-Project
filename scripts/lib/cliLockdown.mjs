// Lock a CLI's realm down before it builds any part, so part code runs in an SES Compartment as it does in the app
// (docs/part-sandbox.md). Without it, src/core/parts/partScript.ts refuses to compile part code in Node: unsandboxed,
// a part from someone else would reach the file system, the network and child processes.
//
// Call it right after createServer. Vite still loads modules once the realm is locked down, and every module of the
// app already loads in a locked realm (the page, the sim worker, the `unit` test project).

/** Lock the realm down through `vite`'s copy of core/realmLockdown.ts. Throws when lockdown did not take. */
export async function lockDownForParts(vite) {
  const { lockdownRealm } = await vite.ssrLoadModule('/src/core/realmLockdown.ts')
  if (!lockdownRealm()) throw new Error('could not lock the realm down; refusing to run part code unsandboxed')
}
