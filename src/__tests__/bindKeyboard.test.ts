/**
 * `buildBindKeyboard` conditional «leave current dir» row (S1 of the
 * command-surface cleanup).
 *
 * Load-bearing facts proven here (not just "renders"):
 *   • isBound=true  → the FIRST inline row is the «leave current dir» button
 *     (callback `bindLeaveCurrent`), and the «create new folder» row follows.
 *   • isBound=false → there is NO `bindLeaveCurrent` button anywhere, and the
 *     FIRST row is «create new folder» (callback `bindCreateFolder`).
 *
 * The same keyboard is the `/topic` wizard's folder picker: its callbacks can be re-targeted
 * (`BindPickerCallbacks`) while the layout — create row, folder grid, nav row — stays the one `/bind` has.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runWithLocale } from '../i18n';
import { BIND_PAGE_SIZE, buildBindKeyboard, checkIsBindPickerExtra, type BindPickerCallbacks } from '../connectors/telegram/bindPicker';

const rootLabel = 'src (root)';

/** Wire identifiers the `bot.action(...)` handlers match — must stay in lockstep. */
const leaveCallback = 'bindLeaveCurrent';
const createCallback = 'bindCreateFolder';

/** Flatten the keyboard's first row into its callback_data list. */
function getRowCallbacks(
  keyboard: ReturnType<typeof buildBindKeyboard>,
  rowIndex: number,
): string[] {
  const rows = keyboard.reply_markup.inline_keyboard;
  return rows[rowIndex].map((button) =>
    'callback_data' in button ? button.callback_data : '',
  );
}

function getAllCallbacks(keyboard: ReturnType<typeof buildBindKeyboard>): string[] {
  return keyboard.reply_markup.inline_keyboard.flatMap((row) =>
    row.map((button) => ('callback_data' in button ? button.callback_data : '')),
  );
}

describe('buildBindKeyboard — «leave current dir» row', () => {
  const subdirs = ['alpha', 'beta'];

  it('bound topic: first row is the leave button, then create-folder', () => {
    const keyboard = buildBindKeyboard(subdirs, rootLabel, 0, 20, true);

    // First row = the leave button, alone (full-width).
    assert.deepEqual(getRowCallbacks(keyboard, 0), [leaveCallback]);
    // Second row = the create-folder button.
    assert.deepEqual(getRowCallbacks(keyboard, 1), [createCallback]);
  });

  it('unbound topic: no leave button anywhere, create-folder is first', () => {
    const keyboard = buildBindKeyboard(subdirs, rootLabel, 0, 20, false);

    const allCallbacks = getAllCallbacks(keyboard);
    assert.ok(
      !allCallbacks.includes(leaveCallback),
      `unbound keyboard must not carry "${leaveCallback}"`,
    );
    // First row = the create-folder button (the leave row is omitted).
    assert.deepEqual(getRowCallbacks(keyboard, 0), [createCallback]);
  });

  it('isBound defaults to false (no leave button when omitted)', () => {
    const keyboard = buildBindKeyboard(subdirs, rootLabel);
    assert.ok(!getAllCallbacks(keyboard).includes(leaveCallback));
    assert.deepEqual(getRowCallbacks(keyboard, 0), [createCallback]);
  });
});

describe('buildBindKeyboard — default callbacks (what /bind acts on)', () => {
  it('a folder button carries its name, the nav row its page numbers', () => {
    const subdirs = Array.from({ length: BIND_PAGE_SIZE + 3 }, (_, index) => `folder${index.toString().padStart(2, '0')}`);
    const firstPage = buildBindKeyboard(subdirs, rootLabel, 0);
    assert.deepEqual(getRowCallbacks(firstPage, 2), ['bind_folder00', 'bind_folder01']);
    const navRow = firstPage.reply_markup.inline_keyboard.at(-1) ?? [];
    assert.deepEqual(navRow.map((button) => ('callback_data' in button ? button.callback_data : '')), ['bind_page_noop', 'bind_page_1']);
  });
});

describe('buildBindKeyboard — the root folder row', () => {
  const subdirs = Array.from({ length: BIND_PAGE_SIZE + 3 }, (_, index) => `folder${index.toString().padStart(2, '0')}`);

  it('sits right after «create» on every page, under the root\'s label, and binds the root', () => {
    for (const page of [0, 1]) {
      const keyboard = buildBindKeyboard(subdirs, rootLabel, page);
      const [rootButton, ...others] = keyboard.reply_markup.inline_keyboard[1];
      assert.equal(others.length, 0, 'the root has a row of its own');
      assert.equal(rootButton.text, `🗂 ${rootLabel}`);
      assert.deepEqual(getRowCallbacks(keyboard, 1), ['bind_.']);
    }
  });

  it('is there with no folder under the root at all', () => {
    assert.deepEqual(getAllCallbacks(buildBindKeyboard([], rootLabel)), [createCallback, 'bind_.']);
  });

  it('a wizard gets it under the index past the listed folders, which no folder button carries', () => {
    const keyboard = buildBindKeyboard(subdirs, rootLabel, 1, BIND_PAGE_SIZE, false, {
      getFolderCallback: (_subdir, index) => `wiz_folder_${index}`,
      getPageCallback: (page) => `wiz_page_${page}`,
      createFolderCallback: 'wiz_create',
    });
    assert.deepEqual(getRowCallbacks(keyboard, 1), [`wiz_folder_${subdirs.length}`]);
    assert.equal(getAllCallbacks(keyboard).filter((data) => data === `wiz_folder_${subdirs.length}`).length, 1);
  });
});

describe('buildBindKeyboard — re-targeted callbacks (the /topic wizard)', () => {
  const wizardCallbacks: BindPickerCallbacks = {
    getFolderCallback: (_subdir, index) => `wiz_folder_${index}`,
    getPageCallback: (page) => `wiz_page_${page}`,
    createFolderCallback: 'wiz_create',
  };
  const subdirs = Array.from({ length: BIND_PAGE_SIZE + 3 }, (_, index) => `folder${index.toString().padStart(2, '0')}`);

  it('the create row and every folder button point at the wizard; none keeps a /bind callback', () => {
    const keyboard = buildBindKeyboard(subdirs, rootLabel, 0, BIND_PAGE_SIZE, false, wizardCallbacks);
    assert.deepEqual(getRowCallbacks(keyboard, 0), ['wiz_create']);
    assert.deepEqual(getRowCallbacks(keyboard, 2), ['wiz_folder_0', 'wiz_folder_1']);
    const own = getAllCallbacks(keyboard).filter((data) => data !== 'bind_page_noop');
    assert.ok(own.every((data) => data.startsWith('wiz_')), `a /bind callback leaked into the wizard's keyboard: ${own.join(', ')}`);
  });

  it('a folder button carries the index in the WHOLE list, so a second page does not restart at 0', () => {
    const keyboard = buildBindKeyboard(subdirs, rootLabel, 1, BIND_PAGE_SIZE, false, wizardCallbacks);
    assert.deepEqual(getRowCallbacks(keyboard, 2), [`wiz_folder_${BIND_PAGE_SIZE}`, `wiz_folder_${BIND_PAGE_SIZE + 1}`]);
    const navRow = keyboard.reply_markup.inline_keyboard.at(-1) ?? [];
    assert.deepEqual(navRow.map((button) => ('callback_data' in button ? button.callback_data : '')), ['wiz_page_0', 'bind_page_noop']);
  });

  it('a cancel button is the last row, below the nav row; without one there is none', () => {
    const withCancel = buildBindKeyboard(subdirs, rootLabel, 0, BIND_PAGE_SIZE, false, { ...wizardCallbacks, cancelButton: { label: 'Cancel', callback: 'wiz_cancel' } });
    const rows = withCancel.reply_markup.inline_keyboard;
    assert.deepEqual(getRowCallbacks(withCancel, rows.length - 1), ['wiz_cancel']);
    assert.deepEqual(getRowCallbacks(withCancel, rows.length - 2), ['bind_page_noop', 'wiz_page_1'], 'the nav row stays above it');
    assert.ok(!getAllCallbacks(buildBindKeyboard(subdirs, rootLabel, 0, BIND_PAGE_SIZE, false, wizardCallbacks)).includes('wiz_cancel'));
  });
});

describe('checkIsBindPickerExtra — which sends are /bind pickers', () => {
  const subdirs = ['alpha', 'beta'];

  it('the keyboard /bind builds is one, as sent and as spread into a larger extra (the /help text sends it with a parse mode)', () => {
    const keyboard = buildBindKeyboard(subdirs, rootLabel);
    assert.equal(checkIsBindPickerExtra(keyboard), true);
    assert.equal(checkIsBindPickerExtra({ parse_mode: 'Markdown', ...keyboard }), true);
  });

  it('the /topic wizard\'s picker is not: it belongs to the wizard, which edits and ends it itself', () => {
    const wizardKeyboard = buildBindKeyboard(subdirs, rootLabel, 0, BIND_PAGE_SIZE, false, {
      getFolderCallback: (_subdir, index) => `wiz_folder_${index}`,
      getPageCallback: (page) => `wiz_page_${page}`,
      createFolderCallback: 'wiz_create',
    });
    assert.equal(checkIsBindPickerExtra(wizardKeyboard), false);
  });

  it('a send with no keyboard, or another keyboard, is not', () => {
    assert.equal(checkIsBindPickerExtra({}), false);
    assert.equal(checkIsBindPickerExtra({ parse_mode: 'Markdown' }), false);
    assert.equal(checkIsBindPickerExtra({ reply_markup: { inline_keyboard: [[{ text: 'x', callback_data: 'y' }]] } }), false);
    assert.equal(checkIsBindPickerExtra({ reply_markup: null }), false);
  });
});

describe('buildBindKeyboard — the arrows speak the topic\'s language', () => {
  const subdirs = ['alpha', 'beta', 'gamma'];
  const pageSize = 1;

  it('a middle page of a Russian topic', () => {
    const keyboard = runWithLocale('ru', () => buildBindKeyboard(subdirs, rootLabel, 1, pageSize));
    assert.deepEqual(keyboard.reply_markup.inline_keyboard.at(-1)?.map((button) => button.text), ['⬅️ Назад', '2/3', 'Вперёд ➡️']);
  });
});
