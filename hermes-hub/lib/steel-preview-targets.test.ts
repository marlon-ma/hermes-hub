import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const patchUrl = new URL('../infra/browser/steel/fix-profile-directory.mjs', import.meta.url);
const sourceRoot = process.env.HERMES_E2E_STEEL_PUPPETEER_DIR;

test('pinned manual-session tracking patch refuses unreviewed upstream code', async () => {
  const patches = await import(patchUrl.href);
  assert.equal(typeof patches.patchManualSessionTracking, 'function');
  assert.throws(() => patches.patchManualSessionTracking('changed upstream'), /reviewed Puppeteer/);
});

test('concurrent preview readers preserve real Chromium targets and failed attachment releases tracking', {
  skip: !sourceRoot, timeout: 60_000,
}, async () => {
  assert.equal(JSON.parse(readFileSync(join(sourceRoot!, 'package.json'), 'utf8')).version, '23.6.0');
  // Copy beside the package so its existing, pinned dependency tree resolves.
  // Never modify the caller's installed Puppeteer or attach to a user browser.
  const isolated = mkdtempSync(join(dirname(sourceRoot!), '.hermes-preview-test-'));
  const { patchManualSessionTracking } = await import(patchUrl.href);
  try {
    cpSync(sourceRoot!, isolated, { recursive: true });
    for (const format of ['esm', 'cjs']) {
      const file = join(isolated, 'lib', format, 'puppeteer/cdp/Connection.js');
      const source = readFileSync(file, 'utf8');
      const patched = patchManualSessionTracking(source);
      assert.throws(() => patchManualSessionTracking(patched), /reviewed Puppeteer/);
      writeFileSync(file, patched);
    }
    const { default: puppeteer } = await import(pathToFileURL(join(isolated, 'lib/esm/puppeteer/puppeteer-core.js')).href);
    const { chromium } = createRequire(import.meta.url)('@playwright/test');
    const browser = await puppeteer.launch({ executablePath: chromium.executablePath(), headless: true });
    try {
      const original = (await browser.pages())[0];
      await original.setContent('<p id="proof">unchanged fixture</p>');
      for (const mode of ['serial', 'concurrent', 'overlapping_serial_readers']) {
        for (let repeat = 0; repeat < 3; repeat++) {
          const observer = await puppeteer.connect({ browserWSEndpoint: browser.wsEndpoint() });
          try {
            const page = (await observer.pages())[0];
            const probe = async () => {
              const session = await page.createCDPSession();
              await session.send('Page.getFrameTree');
              await session.detach();
            };
            const sequentialReader = async () => { await probe(); await probe(); };
            if (mode === 'serial') await sequentialReader();
            else if (mode === 'concurrent') await Promise.all([probe(), probe()]);
            else await Promise.all([sequentialReader(), sequentialReader()]);
            assert.equal((await observer.pages()).length, 1, `${mode} repeat ${repeat} lost Puppeteer target`);
            assert.equal((await browser.pages()).length, 1);
            assert.equal(await original.$eval('#proof', (element: Element) => element.textContent), 'unchanged fixture');
            const connection = page._client().connection();
            await assert.rejects(() => connection.createSession({ targetId: 'nonexistent-fixture-target', type: 'page' }));
            assert.equal(connection.isAutoAttached('nonexistent-fixture-target'), true, 'failed attach poisoned future discovery');
          } finally { await observer.disconnect(); }
        }
      }
    } finally { await browser.close(); }
  } finally { rmSync(isolated, { recursive: true, force: true }); }
});
