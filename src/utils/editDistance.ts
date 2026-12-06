/**
 * @description Edit distance where a swapped adjacent pair (`coutn`) costs one edit, the commonest typo. For short words (a tool key, a command verb):
 * the full table is cheap.
 */
export function getEditDistance(left: string, right: string): number {
  const table = Array.from({ length: left.length + 1 }, (_, leftIndex) => {
    const row = new Array<number>(right.length + 1).fill(0);
    row[0] = leftIndex;
    return row;
  });
  for (let rightIndex = 0; rightIndex <= right.length; rightIndex += 1) table[0][rightIndex] = rightIndex;
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      table[leftIndex][rightIndex] = Math.min(
        table[leftIndex - 1][rightIndex] + 1,
        table[leftIndex][rightIndex - 1] + 1,
        table[leftIndex - 1][rightIndex - 1] + substitutionCost,
      );
      const isSwappedPair =
        leftIndex > 1 &&
        rightIndex > 1 &&
        left[leftIndex - 1] === right[rightIndex - 2] &&
        left[leftIndex - 2] === right[rightIndex - 1];
      if (isSwappedPair) {
        table[leftIndex][rightIndex] = Math.min(table[leftIndex][rightIndex], table[leftIndex - 2][rightIndex - 2] + 1);
      }
    }
  }
  return table[left.length][right.length];
}
