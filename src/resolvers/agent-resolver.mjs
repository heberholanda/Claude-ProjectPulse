// @ts-check
/** @typedef {import('../types.d.ts').Agent} Agent */

/**
 * Stable agent identity: `main:<sessionId>` / `sub:<sessionId>:<agentId>`.
 * @param {{ sessionId: string, kind: 'main' | 'subagent' | string, agentId?: string, subagentType?: string }} input
 * @returns {Agent}
 */
export function resolveAgent({ sessionId, kind, agentId, subagentType }) {
  const isSub = kind === 'subagent' || kind === 'sub';
  if (!isSub) return { id: `main:${sessionId}`, sessionId, role: 'main' };
  /** @type {Agent} */
  const a = { id: `sub:${sessionId}:${agentId ?? 'unknown'}`, sessionId, role: 'subagent' };
  if (subagentType) a.type = subagentType;
  return a;
}
