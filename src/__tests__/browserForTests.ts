/**
 * Whether this machine has the Chromium `playwright-core` drives. A check that needs one is skipped without it: the CI of the public
 * repository installs none (`test.yml`), and it runs on a development machine (`npx playwright install chromium`).
 */
import * as fs from 'node:fs';
import { chromium } from 'playwright-core';

export const skipWithoutBrowser: string | false = fs.existsSync(chromium.executablePath()) ? false : 'no Chromium here: npx playwright install chromium';
