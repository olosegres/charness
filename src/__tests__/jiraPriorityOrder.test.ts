/**
 * @description The site's priority order as the Jira connector keeps it (`connectors/jira/priorityOrder.ts`): what an issue's
 * `priority` ranks as (its place in the site's list, never its name), when the list is read again (hourly, and for an id it does not
 * hold at most once per 10 min), and what a list that cannot be read does (one warning, everything ranks 0). Driven over a scripted
 * client and clock. The setup check's read is `jiraConnector.test.ts` › "the site's priority list"; the poll's use of it is
 * `jiraInbound.test.ts` › "the one cap on task agents (D10)".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JiraPriorityOrder, jiraPriorityListRefreshMs, jiraPriorityUnknownRereadMinMs } from '../connectors/jira/priorityOrder';
import type { JiraPriority } from '../connectors/jira/client';

const defaultList: JiraPriority[] = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
  { id: '4', name: 'Low' },
  { id: '5', name: 'Lowest' },
];
const minuteMs = 60 * 1000;

/** A priority order over a site whose list `getList` gives (a thrown error is a failed read), on a clock the test moves. */
function createOrder(getList: () => JiraPriority[]) {
  let nowMs = 0;
  let readCount = 0;
  const order = new JiraPriorityOrder({
    client: {
      getPriorities: async () => {
        readCount += 1;
        return getList();
      },
    },
    now: () => nowMs,
  });
  return {
    order,
    advance: (ms: number): void => {
      nowMs += ms;
    },
    getReadCount: (): number => readCount,
  };
}

/** Everything `console.log` and `console.warn` are told while `run` runs. */
async function collectLines(run: () => Promise<void>): Promise<{ logs: string[]; warnings: string[] }> {
  const logs = mock.method(console, 'log', () => {});
  const warnings = mock.method(console, 'warn', () => {});
  try {
    await run();
    return {
      logs: logs.mock.calls.map((call) => String(call.arguments[0])),
      warnings: warnings.mock.calls.map((call) => String(call.arguments[0])),
    };
  } finally {
    logs.mock.restore();
    warnings.mock.restore();
  }
}

describe('JiraPriorityOrder', () => {
  it('ranks by the place in the site\'s list, under the issue\'s own name; no priority is null', async () => {
    const { order } = createOrder(() => defaultList);
    await collectLines(() => order.read());
    assert.deepEqual(order.toTrackerPriority({ id: '1', name: 'Highest' }), { rank: -2, label: 'Highest', isTop: true });
    assert.deepEqual(order.toTrackerPriority({ id: '3', name: 'Medium' }), { rank: 0, label: 'Medium', isTop: false });
    assert.deepEqual(order.toTrackerPriority({ id: '5', name: 'Lowest' }), { rank: 2, label: 'Lowest', isTop: false });
    assert.equal(order.toTrackerPriority(null), null);
    assert.equal(order.toTrackerPriority(undefined), null);
  });

  it('by the id, never the name: a site whose admin renamed and re-ordered its levels ranks as its list says', async () => {
    const { order } = createOrder(() => [{ id: '10', name: 'Blocker' }, { id: '3', name: 'Normal' }, { id: '11', name: 'Minor' }]);
    await collectLines(() => order.read());
    assert.deepEqual(order.toTrackerPriority({ id: '3', name: 'Normal' }), { rank: 0, label: 'Normal', isTop: false });
    assert.deepEqual(order.toTrackerPriority({ id: '10', name: 'Blocker' }), { rank: -1, label: 'Blocker', isTop: true });
  });

  it('a priority the list does not hold ranks 0 under its own name — never the top', async () => {
    const { order } = createOrder(() => defaultList);
    await collectLines(() => order.read());
    assert.deepEqual(order.toTrackerPriority({ id: '99', name: 'Urgent' }), { rank: 0, label: 'Urgent', isTop: false });
  });

  it('the list is logged when read, and again only when it changed', async () => {
    let list = defaultList;
    const { order } = createOrder(() => list);
    const { logs } = await collectLines(async () => {
      await order.read();
      await order.read();
      list = [...defaultList, { id: '6', name: 'Trivial' }];
      await order.read();
    });
    assert.deepEqual(logs, ['[jira] priorities: Highest, High, Medium, Low, Lowest', '[jira] priorities: Highest, High, Medium, Low, Lowest, Trivial']);
  });

  it('a list that cannot be read: ONE warning while it keeps failing, every priority ranks 0 (FIFO), and a read that works again restores the order', async () => {
    let isFailing = true;
    const { order, advance } = createOrder(() => {
      if (isFailing) throw new Error('Jira 403: forbidden');
      return defaultList;
    });
    const failing = await collectLines(async () => {
      await order.read();
      advance(jiraPriorityListRefreshMs);
      await order.refreshFor([{ id: '1', name: 'Highest' }]);
    });
    assert.deepEqual(failing.warnings, ['[jira] the site\'s priority list could not be read, so issues wait for a task-agent slot in the order they came: Jira 403: forbidden']);
    assert.deepEqual(order.toTrackerPriority({ id: '1', name: 'Highest' }), { rank: 0, label: 'Highest', isTop: false });
    isFailing = false;
    advance(jiraPriorityListRefreshMs);
    const recovered = await collectLines(() => order.refreshFor([]));
    assert.deepEqual(recovered.logs, ['[jira] priorities: Highest, High, Medium, Low, Lowest']);
    assert.equal(order.toTrackerPriority({ id: '1', name: 'Highest' })?.rank, -2);
  });

  it('refreshFor: the first call reads; then the list is read again once an hour old, or for an id it does not hold once 10 minutes old — known ids and no priority read nothing sooner', async () => {
    const { order, advance, getReadCount } = createOrder(() => defaultList);
    await collectLines(async () => {
      await order.refreshFor([null]);
      assert.equal(getReadCount(), 1, 'never read: read now');
      advance(jiraPriorityUnknownRereadMinMs - 1);
      await order.refreshFor([{ id: '2', name: 'High' }, null, undefined]);
      await order.refreshFor([{ id: '99', name: 'Urgent' }]);
      assert.equal(getReadCount(), 1, 'an unknown id within 10 minutes of the last read waits');
      advance(1);
      await order.refreshFor([{ id: '99', name: 'Urgent' }]);
      assert.equal(getReadCount(), 2, 'an unknown id 10 minutes after the last read: read again');
      await order.refreshFor([{ id: '99', name: 'Urgent' }]);
      assert.equal(getReadCount(), 2, 'and not again at once');
      advance(jiraPriorityListRefreshMs - minuteMs);
      await order.refreshFor([{ id: '3', name: 'Medium' }]);
      assert.equal(getReadCount(), 2);
      advance(minuteMs);
      await order.refreshFor([{ id: '3', name: 'Medium' }]);
      assert.equal(getReadCount(), 3, 'an hour old: read again');
    });
  });
});
