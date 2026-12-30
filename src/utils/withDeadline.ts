/**
 * @description What `work` resolves to, or an error once `timeoutMs` have passed. The work is NOT cancelled: it runs on, and what
 * becomes of it reaches nobody.
 */
export async function withDeadline<TResult>(work: Promise<TResult>, timeoutMs: number): Promise<TResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
