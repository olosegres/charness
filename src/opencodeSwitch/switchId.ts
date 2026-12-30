import { randomBytes } from 'node:crypto';

const timeRadix = 36;
const randomByteCount = 4;

/** @description The id of a switch to OpenCode 2; it names a folder, and tells when the switch began. */
export function createOpenCodeSwitchId(nowMs: number): string {
  return `${nowMs.toString(timeRadix)}-${randomBytes(randomByteCount).toString('hex')}`;
}

/** @description When the switch with this id began; `null` for an id that does not tell. */
export function getOpenCodeSwitchTime(id: string): number | null {
  const time = /^([0-9a-z]+)-[0-9a-f]+$/.exec(id)?.[1];
  return time === undefined ? null : Number.parseInt(time, timeRadix);
}
