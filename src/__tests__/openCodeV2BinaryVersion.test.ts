/** Asking the bot's own OpenCode 2 binary its version (`openCodeV2/binaryVersion.ts`), on a stand-in that says where it looks. */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkIsOpenCodeV2Installed, readInstalledOpenCodeV2Version } from '../openCodeV2/binaryVersion';
import { getOpenCodeV2BinaryPath } from '../openCodeV2/openCodeV2Server';

const executableMode = 0o755;

describe('the version of the OpenCode 2 in use', () => {
  let folder = '';
  let seenFile = '';

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-version-test-'));
    seenFile = path.join(folder, 'seen');
  });

  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  function installBinary(script: string, mode = executableMode): void {
    const binary = getOpenCodeV2BinaryPath(folder);
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, `#!/bin/sh\n${script}\n`, { mode });
  }

  it('is what the binary prints; it is asked in folders of its own, which are gone afterwards', async () => {
    installBinary(`echo "$HOME|$XDG_DATA_HOME|$XDG_CONFIG_HOME|\${OPENCODE_CONFIG:-none}|$PWD" > '${seenFile}'\necho 'opencode v2.5.1'`);
    const former = process.env.OPENCODE_CONFIG;
    process.env.OPENCODE_CONFIG = '/somewhere/opencode.json';
    try {
      assert.equal(checkIsOpenCodeV2Installed(folder), true);
      assert.deepEqual(await readInstalledOpenCodeV2Version(folder), { version: '2.5.1' });
    } finally {
      if (former === undefined) delete process.env.OPENCODE_CONFIG;
      else process.env.OPENCODE_CONFIG = former;
    }
    const [home, dataHome, configHome, config, cwd] = fs.readFileSync(seenFile, 'utf8').trim().split('|');
    assert.notEqual(home, os.homedir());
    assert.ok(dataHome.startsWith(`${home}/`) && configHome.startsWith(`${home}/`), 'nothing of the user\'s own OpenCode is opened');
    assert.equal(config, 'none');
    assert.equal(cwd, home, 'no opencode.json of the bot\'s folder is read');
    assert.equal(fs.existsSync(path.dirname(home)), false);
  });

  it('says a binary that is not there is missing, and one that fails is there and silent', async () => {
    assert.equal(checkIsOpenCodeV2Installed(folder), false);
    assert.deepEqual(await readInstalledOpenCodeV2Version(folder), { version: null, failureReason: 'not installed', isBinaryMissing: true, isEndedByItself: false });
    installBinary('exit 3');
    assert.deepEqual(await readInstalledOpenCodeV2Version(folder), { version: null, failureReason: 'exit 3', isBinaryMissing: false, isEndedByItself: true });
  });

  it('takes a file that may not be run for no binary: the server cannot start it either', () => {
    installBinary('echo 2.5.1', 0o644);
    assert.equal(checkIsOpenCodeV2Installed(folder), false);
  });
});
