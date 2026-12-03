/** When each request was first seen here: the order they are listed in, and the whole of its meter. */
const seen = new Map<string, number>();

export function seenAt(approvalId: string, now: number = Date.now()): number {
  let at = seen.get(approvalId);
  if (at === undefined) seen.set(approvalId, (at = now));
  return at;
}
