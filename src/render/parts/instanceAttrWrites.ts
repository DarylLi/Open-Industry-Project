// The per-instance attributes the instance pool copies into its merged banks after they change
// (instancePool.ts syncInstancedAttrs), and a counter their writers bump on every write.
//
// Comparing every member's attribute versions on every frame cost 1.5 ms a frame on the 400-station
// reference line (800 parts), with nothing changing. So the pool compares only on a frame after a
// write, and a pooled bank may carry only the attributes named here,
// and every write to one calls noteInstanceAttrWrite. The pool refuses a bank with any other
// per-instance attribute, which then draws unpooled and stays correct.

/** the belt fabric's per-instance attributes (beltFabricBank.ts), the only ones a pooled bank carries */
export const POOL_FOLLOWED_INSTANCE_ATTRS: ReadonlySet<string> = new Set(['fabricScroll', 'fabricUv'])

let writes = 0

/** call after writing any attribute in POOL_FOLLOWED_INSTANCE_ATTRS */
export function noteInstanceAttrWrite(): void {
  writes++
}

/** how many writes there have been; the pool syncs when it differs from the count it last saw */
export function instanceAttrWriteCount(): number {
  return writes
}
