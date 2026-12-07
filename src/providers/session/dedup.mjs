// @ts-check
/** @typedef {import('../../types.d.ts').UsageEvent} UsageEvent */

/**
 * Global dedup by event id. First occurrence wins (input order); the other
 * files where the same id showed up are recorded in `alsoSeenIn`.
 * Inputs are not mutated.
 * @param {UsageEvent[][]} listOfEventLists
 * @returns {UsageEvent[]}
 */
export function dedupGlobal(listOfEventLists) {
  /** @type {Map<string, UsageEvent>} */
  const byId = new Map();
  for (const list of listOfEventLists) {
    for (const ev of list) {
      const winner = byId.get(ev.id);
      if (!winner) {
        byId.set(ev.id, { ...ev, ...(ev.alsoSeenIn ? { alsoSeenIn: [...ev.alsoSeenIn] } : {}) });
        continue;
      }
      const others = [ev.source.file, ...(ev.alsoSeenIn ?? [])];
      for (const f of others) {
        if (f === winner.source.file) continue;
        winner.alsoSeenIn ??= [];
        if (!winner.alsoSeenIn.includes(f)) winner.alsoSeenIn.push(f);
      }
    }
  }
  return [...byId.values()];
}
