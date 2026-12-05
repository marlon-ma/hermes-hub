import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const patchUrl = new URL('../infra/browser/steel/fix-profile-directory.mjs', import.meta.url);
const original = `const userDataDir = options.userDataDir || options.persist === true
  ? path.join(dirname(fileURLToPath(import.meta.url)), "..", "..", "user-data-dir")
  : env.CHROME_USER_DATA_DIR || path.join(os.tmpdir(), "steel-chrome");`;

test('pinned Steel uses the exact requested profile path, retaining only the legacy fallback', async () => {
  assert.ok(existsSync(fileURLToPath(patchUrl)), 'The deployed Steel directory precedence fix is missing');
  const { patchDirectorySelection } = await import(patchUrl.href);
  const patched = patchDirectorySelection(original);
  const path = await import('node:path');
  const choose = new Function('options', 'env', 'path', 'dirname', 'fileURLToPath', 'os', patched.replaceAll('import.meta.url', '"file:///app/api/build/services/session.service.js"') + '; return userDataDir;');
  const select = (options: object) => choose(options, {}, path, path.dirname, fileURLToPath, { tmpdir: () => '/tmp' });
  assert.equal(select({ userDataDir:'/data/profiles/account-a', persist:true }), '/data/profiles/account-a');
  assert.equal(select({ userDataDir:'/data/profiles/account-b', persist:true }), '/data/profiles/account-b');
  assert.equal(select({ userDataDir:'/tmp/hermes-browser-sessions/session-a', persist:false }), '/tmp/hermes-browser-sessions/session-a');
  assert.equal(select({ persist:false }), '/tmp/steel-chrome');
  assert.equal(select({ persist:true }), '/app/api/user-data-dir');
  assert.throws(() => patchDirectorySelection(patched), /exactly one/);
  assert.throws(() => patchDirectorySelection('const userDataDir = changedUpstream();'), /exactly one/);
});

test('Steel listener cleanup cannot trigger Puppeteer Browser disposal before awaited shutdown', async () => {
  const { patchBrowserListenerCleanup } = await import(patchUrl.href);
  const patched = patchBrowserListenerCleanup('this.browserInstance?.removeAllListeners(); this.removeAllListeners();');
  const events: string[] = [];
  let implicitClose = 0;
  let ownCleanup = 0;
  new Function(patched).call({
    browserInstance: { removeAllListeners: (event?: string) => event ? events.push(event) : implicitClose++ },
    removeAllListeners: () => ownCleanup++,
  });
  assert.equal(implicitClose, 0);
  assert.equal(ownCleanup, 1);
  assert.deepEqual(events, ['error', 'close', 'targetcreated', 'targetchanged', 'targetdestroyed', 'disconnected']);
  assert.throws(() => patchBrowserListenerCleanup(patched), /exactly one/);
  assert.throws(() => patchBrowserListenerCleanup('changed upstream'), /exactly one/);
});

test('Steel reports failed profile flushing after cleaning up instead of claiming release success', async () => {
  const { patchShutdownErrorPropagation } = await import(patchUrl.href);
  const original = `try { throw new Error('flush failed'); } catch (error) {
    this.browserInstance = null;
    this.shuttingDown = false;
  }`;
  const patched = patchShutdownErrorPropagation(original);
  const state = { browserInstance: {}, shuttingDown: true };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await assert.rejects(() => new AsyncFunction(patched).call(state), /flush failed/);
  assert.equal(state.browserInstance, null);
  assert.equal(state.shuttingDown, false);
  assert.throws(() => patchShutdownErrorPropagation(patched), /exactly one/);
});
