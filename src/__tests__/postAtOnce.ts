import type { ToolSendTurn } from '../utils/toolSendLine';

/** @description `postInTurn` of a sender whose test has no other call to wait for and no streamed text: the post runs at once. */
export function postAtOnce<TTarget, TResult>(_target: TTarget, _signal: AbortSignal | undefined, post: (turn: ToolSendTurn) => Promise<TResult>): Promise<TResult> {
  return post({ noteProgress: () => {} });
}
