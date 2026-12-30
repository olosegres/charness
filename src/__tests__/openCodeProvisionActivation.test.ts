/**
 * @description `ACTIVE.json` of format 2: what the switch writes, sets aside and puts back (`opencodeProvision/activationFile.ts`),
 * and how the selector reads it — any version means OpenCode 2, the older `{ pin }` file means what it did, and a file that
 * cannot be read has an answer of its own.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkIsOpenCodeV2ActivationUnreadableOf,
  getOpenCodeV2ActivationOf,
  getOpenCodeV2ActivationPath,
  readOpenCodeV2Activation,
  unreadableOpenCodeV2Activation,
} from '../openCodeV2/selectOpenCodeVersion';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { restoreOpenCodeV2Activation, setAsideOpenCodeV2Activation, writeOpenCodeV2Activation } from '../opencodeProvision/activationFile';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-activation-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function createDataDirectory(content?: string): string {
  const dataDirectory = fs.mkdtempSync(path.join(root, 'data-'));
  if (content !== undefined) {
    fs.mkdirSync(path.join(dataDirectory, 'opencode2'), { recursive: true });
    fs.writeFileSync(getOpenCodeV2ActivationPath(dataDirectory), content);
  }
  return dataDirectory;
}

const read = (content: string) => readOpenCodeV2Activation(createDataDirectory(content));

describe('the file the switch writes', () => {
  test('reads as OpenCode 2, with its switch and the providers to sign in first', () => {
    const dataDirectory = createDataDirectory();
    writeOpenCodeV2Activation(dataDirectory, { switchId: 's1', signInFirst: ['openai'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(getOpenCodeV2ActivationPath(dataDirectory), 'utf8')), {
      format: 2,
      openCode: pinnedOpenCodeV2Version,
      switchId: 's1',
      signInFirst: ['openai'],
    });
    assert.deepEqual(readOpenCodeV2Activation(dataDirectory), { switchId: 's1', signInFirst: ['openai'] });
    assert.deepEqual(fs.readdirSync(path.join(dataDirectory, 'opencode2')), ['ACTIVE.json']);
  });

  test('has no `pin`: a release without the switch stays on OpenCode 1', () => {
    const dataDirectory = createDataDirectory();
    writeOpenCodeV2Activation(dataDirectory, { switchId: 's1', signInFirst: [] });
    assert.equal(JSON.parse(fs.readFileSync(getOpenCodeV2ActivationPath(dataDirectory), 'utf8')).pin, undefined);
  });

  test('stays OpenCode 2 for a build with another pin', () => {
    assert.deepEqual(read(JSON.stringify({ format: 2, openCode: '2.0.0', switchId: 's1', signInFirst: [] })), { switchId: 's1', signInFirst: [] });
  });

  test('set aside it is OpenCode 1, and it can be put back', () => {
    const dataDirectory = createDataDirectory();
    writeOpenCodeV2Activation(dataDirectory, { switchId: 's1', signInFirst: [] });
    assert.equal(setAsideOpenCodeV2Activation(dataDirectory), true);
    assert.equal(readOpenCodeV2Activation(dataDirectory), null);
    assert.equal(restoreOpenCodeV2Activation(dataDirectory), true);
    assert.deepEqual(readOpenCodeV2Activation(dataDirectory), { switchId: 's1', signInFirst: [] });
  });

  test('with no file there is nothing to set aside or put back', () => {
    const dataDirectory = createDataDirectory();
    assert.equal(setAsideOpenCodeV2Activation(dataDirectory), false);
    assert.equal(restoreOpenCodeV2Activation(dataDirectory), false);
  });

  test('a file that cannot be parsed can be set aside', () => {
    const dataDirectory = createDataDirectory('not json');
    assert.equal(setAsideOpenCodeV2Activation(dataDirectory), true);
    assert.equal(readOpenCodeV2Activation(dataDirectory), null);
  });
});

describe('a file that cannot be read', () => {
  const unreadable: Record<string, string> = {
    'not JSON': 'not json',
    'half written': '{"format": 2, "openCo',
    'not an object': 'null',
    'a list': '[]',
    'format 2 with no version': '{"format":2,"switchId":"s1"}',
    'a later format': '{"format":3,"openCode":"3.0.0"}',
  };

  for (const [title, content] of Object.entries(unreadable)) {
    test(title, () => {
      const dataDirectory = createDataDirectory(content);
      assert.equal(readOpenCodeV2Activation(dataDirectory), unreadableOpenCodeV2Activation);
      assert.equal(getOpenCodeV2ActivationOf(dataDirectory), null);
      assert.equal(checkIsOpenCodeV2ActivationUnreadableOf(dataDirectory), true);
    });
  }

  test('a folder in its place', () => {
    const dataDirectory = createDataDirectory();
    fs.mkdirSync(getOpenCodeV2ActivationPath(dataDirectory), { recursive: true });
    assert.equal(readOpenCodeV2Activation(dataDirectory), unreadableOpenCodeV2Activation);
  });

  test('no file, a file of format 2 and an old one of another pin are all readable', () => {
    for (const content of [undefined, '{"format":2,"openCode":"2.5.1","switchId":"s1"}', '{"pin":"2.0.0"}']) {
      assert.equal(checkIsOpenCodeV2ActivationUnreadableOf(createDataDirectory(content)), false, content);
    }
  });

  test('the answer is the one of the process\'s first question, as the activation is', () => {
    const dataDirectory = createDataDirectory('not json');
    assert.equal(checkIsOpenCodeV2ActivationUnreadableOf(dataDirectory), true);
    writeOpenCodeV2Activation(dataDirectory, { switchId: 's1', signInFirst: [] });
    assert.equal(checkIsOpenCodeV2ActivationUnreadableOf(dataDirectory), true);
    assert.equal(getOpenCodeV2ActivationOf(dataDirectory), null);
  });
});
