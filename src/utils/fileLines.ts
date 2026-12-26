/**
 * @description Walks the lines of a file in steps, from either end, handing on one line at a time as its raw bytes. For the files that grow
 * without bound (a Claude conversation's transcript): Node makes no string over 512 MB and reads no file over 2 GB in one call, and a reader that
 * wants the last few messages should not pay for the whole file.
 */

import * as fs from 'node:fs';

/** How much of the file one read takes. */
const readChunkBytes = 1024 * 1024;
const newlineByte = 0x0a;

/**
 * Takes one line, never an empty one: its bytes without the newline, which are valid during the call only, and where in the file they start. `true`
 * ends the walk. A last line without a newline is handed as it is: it can be half written.
 */
export type TakeLine = (lineBytes: Buffer, lineStart: number) => boolean;

interface ReadRequest {
  position: number;
  length: number;
}

/** The steps of a walk: what to read next, answered with the bytes. A line is split only at newline bytes, never inside a UTF-8 character. */
type LineWalk = Generator<ReadRequest, void, Buffer>;

function* walkBackwards(size: number, takeLine: TakeLine): LineWalk {
  let position = size;
  /** The pieces of a line whose start is in a chunk not read yet. */
  let linePieces: Buffer[] = [];
  while (position > 0) {
    const length = Math.min(readChunkBytes, position);
    position -= length;
    const chunk = yield { position, length };
    let lineEnd = length;
    let newlineIndex = chunk.lastIndexOf(newlineByte);
    while (newlineIndex >= 0) {
      const lineBytes = joinPieces([chunk.subarray(newlineIndex + 1, lineEnd), ...linePieces]);
      linePieces = [];
      if (lineBytes.length > 0 && takeLine(lineBytes, position + newlineIndex + 1)) return;
      lineEnd = newlineIndex;
      newlineIndex = lineEnd === 0 ? -1 : chunk.lastIndexOf(newlineByte, lineEnd - 1);
    }
    linePieces.unshift(chunk.subarray(0, lineEnd));
  }
  const firstLineBytes = joinPieces(linePieces);
  if (firstLineBytes.length > 0) takeLine(firstLineBytes, 0);
}

function* walkForwards(size: number, takeLine: TakeLine): LineWalk {
  let position = 0;
  let lineStart = 0;
  let linePieces: Buffer[] = [];
  while (position < size) {
    const length = Math.min(readChunkBytes, size - position);
    const chunk = yield { position, length };
    let pieceStart = 0;
    let newlineIndex = chunk.indexOf(newlineByte);
    while (newlineIndex >= 0) {
      const lineBytes = joinPieces([...linePieces, chunk.subarray(pieceStart, newlineIndex)]);
      linePieces = [];
      if (lineBytes.length > 0 && takeLine(lineBytes, lineStart)) return;
      pieceStart = newlineIndex + 1;
      lineStart = position + pieceStart;
      newlineIndex = chunk.indexOf(newlineByte, pieceStart);
    }
    linePieces.push(chunk.subarray(pieceStart));
    position += length;
  }
  const lastLineBytes = joinPieces(linePieces);
  if (lastLineBytes.length > 0) takeLine(lastLineBytes, lineStart);
}

function joinPieces(pieces: readonly Buffer[]): Buffer {
  return pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
}

function checkIsWholeRead({ position, length }: ReadRequest, bytesRead: number): void {
  if (bytesRead < length) throw new Error(`the file ended at ${position + bytesRead} while it was read`);
}

function walkSync(filePath: string, createWalk: (size: number) => LineWalk): number | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = fs.fstatSync(fd);
    const walk = createWalk(size);
    let step = walk.next();
    while (!step.done) {
      const chunk = Buffer.alloc(step.value.length);
      checkIsWholeRead(step.value, fs.readSync(fd, chunk, 0, step.value.length, step.value.position));
      step = walk.next(chunk);
    }
    return size;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @description Hand the lines of `filePath` to `takeLine` from the LAST to the first, reading no more of the file than the walk needs. Returns the
 * size the file had, or `null` when it could not be read; what was handed before a failure midway stands.
 */
export function walkFileLinesBackwardsSync(filePath: string, takeLine: TakeLine): number | null {
  return walkSync(filePath, (size) => walkBackwards(size, takeLine));
}

/** @description {@link walkFileLinesBackwardsSync} from the first line to the last. */
export function walkFileLinesSync(filePath: string, takeLine: TakeLine): number | null {
  return walkSync(filePath, (size) => walkForwards(size, takeLine));
}

/** @description {@link walkFileLinesBackwardsSync} without blocking the event loop between two reads. */
export async function walkFileLinesBackwards(filePath: string, takeLine: TakeLine): Promise<number | null> {
  let file: fs.promises.FileHandle;
  try {
    file = await fs.promises.open(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await file.stat();
    const walk = walkBackwards(size, takeLine);
    let step = walk.next();
    while (!step.done) {
      const chunk = Buffer.alloc(step.value.length);
      const { bytesRead } = await file.read(chunk, 0, step.value.length, step.value.position);
      checkIsWholeRead(step.value, bytesRead);
      step = walk.next(chunk);
    }
    return size;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}
