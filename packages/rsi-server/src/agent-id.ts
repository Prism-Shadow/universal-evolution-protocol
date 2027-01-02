/** Historical local stacks stored an omitted Agent as null. The current default is `default_agent`. */
export const DEFAULT_AGENT_ID = "default_agent";

export function canonicalAgentId(agentId: string | null | undefined): string {
  return agentId ?? DEFAULT_AGENT_ID;
}

export function sameAgentId(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  return canonicalAgentId(left) === canonicalAgentId(right);
}

/** Unrestricted console tokens keep `agentId === null` and may see every Agent. */
export function tokenAllowsAgent(
  tokenAgentId: string | null | undefined,
  resourceAgentId: string | null | undefined,
): boolean {
  return tokenAgentId == null || sameAgentId(tokenAgentId, resourceAgentId);
}
