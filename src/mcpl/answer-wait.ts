/** Default per-request timeout in milliseconds (see McplServerConfig.requestTimeoutMs).
 *  A live-but-wedged server (accepts requests, never answers, never closes its
 *  transport) would otherwise freeze the awaiting agent turn forever — no
 *  endTurn, no further wakes, zero errors anywhere. 60s is generous for real
 *  tool work while still bounding the hang. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/**
 * A server tool's description, with how long this host waits for its answer
 * where the tool itself takes a timeout. Such a tool offers the model a wait
 * of the model's choosing, which the host's own can cut short, and its server
 * can't say so: it doesn't know the host's setting. No other tool gets the
 * sentence, as a tool list is paid for on every request.
 */
export function describeAnswerWait(
  tool: { description?: string; inputSchema: unknown },
  { requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, cancels = false }: { requestTimeoutMs?: number; cancels?: boolean } = {},
): string {
  const description = tool.description ?? '';
  const properties = (tool.inputSchema as { properties?: unknown } | null | undefined)?.properties;
  const own = properties && typeof properties === 'object' ? Object.keys(properties).find((name) => /timeout/i.test(name)) : undefined;
  if (own === undefined) return description;
  const seconds = requestTimeoutMs / 1000;
  const wait = requestTimeoutMs > 0
    ? `This host waits at most ${seconds} second${seconds === 1 ? '' : 's'} for this tool's answer, even if \`${own}\` is longer. ` +
      (cancels ? 'It then asks the server to cancel, but what the call started may go on.' : 'The end of that wait doesn\'t stop what the call started.')
    : 'This host sets no limit on its own wait for this tool\'s answer.';
  return description ? `${description}\n${wait}` : wait;
}
