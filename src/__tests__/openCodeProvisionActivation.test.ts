/**
 * @description `ACTIVE.json` of format 2: what the switch writes and takes back (`opencodeProvision/activationFile.ts`),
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
import { deleteOpenCodeV2Activation, writeOpenCodeV2Activation } from '../opencodeProvision/activationFile';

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

  test('deleted it is OpenCode 1, also when it could not be parsed or was not there', () => {
    for (const content of ['{"format":2,"openCode":"2.5.1","switchId":"s1"}', 'not json', undefined]) {
      const dataDirectory = createDataDirectory(content);
      deleteOpenCodeV2Activation(dataDirectory);
      assert.equal(readOpenCodeV2Activation(dataDirectory), null, content);
    }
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

describe('topics that were taken over to OpenCode 2 (`state.json`)', () => {
  const createSwitched = (content: string | undefined, state: unknown = { openCodeSwitch: { id: 's1', signInFirst: ['openai'] } }): string => {
    const dataDirectory = createDataDirectory(content);
    fs.writeFileSync(path.join(dataDirectory, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));
    return dataDirectory;
  };

  test('stay there when the file is lost or cannot be read: OpenCode 1 does not know their conversations', () => {
    for (const content of [undefined, 'not json', '{"pin":"2.0.0"}']) {
      const dataDirectory = createSwitched(content);
      assert.deepEqual(getOpenCodeV2ActivationOf(dataDirectory), { switchId: 's1', signInFirst: ['openai'] }, content);
      assert.equal(checkIsOpenCodeV2ActivationUnreadableOf(dataDirectory), false, content);
    }
  });

  test('do not change what a file that can be read says', () => {
    const dataDirectory = createSwitched('{"format":2,"openCode":"2.5.1","switchId":"s2","signInFirst":[]}');
    assert.deepEqual(getOpenCodeV2ActivationOf(dataDirectory), { switchId: 's2', signInFirst: [] });
  });

  test('a state of a bot that never switched, or one that cannot be read, leaves it to the file', () => {
    for (const state of [{ agents: {} }, 'not json', 'null', { openCodeSwitch: 'yes' }]) {
      assert.equal(getOpenCodeV2ActivationOf(createSwitched(undefined, state)), null);
      assert.equal(checkIsOpenCodeV2ActivationUnreadableOf(createSwitched('not json', state)), true);
    }
  });
});
