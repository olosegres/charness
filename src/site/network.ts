/** What the site's commands read from outside: bounded in bytes, in time and in requests at once, a failure told apart from an absence. */

export const networkTimeoutMs = 30_000;
/** How many addresses are asked at once. */
export const requestsAtOnce = 6;
const missingStatuses = [404, 410];

/** `missing`: the server says there is no such page; `unknown`: it could not be asked, which says nothing about the page. */
export type PageAnswer = { state: 'live' } | { state: 'missing' | 'unknown'; reason: string };

/** @description `run` over `items`, at most `limit` at a time, the results in the items' order. */
export async function mapWithLimit<TItem, TResult>(items: readonly TItem[], limit: number, run: (item: TItem) => Promise<TResult>): Promise<TResult[]> {
  const results: TResult[] = [];
  let nextIndex = 0;
  const workThrough = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, workThrough));
  return results;
}

/** @description The body of `response` as text; a body past `maxBytes` is dropped and refused. */
export async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    // Leaving the loop by a throw cancels the rest of the body.
    if (length > maxBytes) throw new Error(`the answer is over ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** @description Whether a page is there. A server that refuses HEAD is asked again with GET. */
export async function askForPage(url: string, request: typeof fetch = fetch): Promise<PageAnswer> {
  // Asking again would not help: not a lost network, an address to correct.
  if (!URL.canParse(url)) return { state: 'missing', reason: 'is no valid address' };
  try {
    const head = await request(url, { method: 'HEAD', signal: AbortSignal.timeout(networkTimeoutMs) });
    if (head.ok) return { state: 'live' };
    const response = await request(url, { signal: AbortSignal.timeout(networkTimeoutMs) });
    await response.body?.cancel();
    if (response.ok) return { state: 'live' };
    return { state: missingStatuses.includes(response.status) ? 'missing' : 'unknown', reason: `answers ${response.status}` };
  } catch (error) {
    return { state: 'unknown', reason: error instanceof Error ? error.message : 'cannot be reached' };
  }
}
