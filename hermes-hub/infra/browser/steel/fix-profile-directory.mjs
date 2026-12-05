// Narrow, fail-closed correction for the pinned Steel 0.5.2 image. Change both
// the shipped source and executed JS, and refuse an unreviewed upstream shape.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function patchDirectorySelection(source) {
  const expression = /const userDataDir =\s*options\.userDataDir \|\| options\.persist === true\s*\? path\.join\(dirname\(fileURLToPath\(import\.meta\.url\)\), "\.\.", "\.\.", "user-data-dir"\)\s*:\s*env\.CHROME_USER_DATA_DIR \|\| path\.join\(os\.tmpdir\(\), "steel-chrome"\);/g;
  const matches = [...source.matchAll(expression)];
  if (matches.length !== 1) throw new Error('Expected exactly one reviewed Steel userDataDir expression');
  return source.replace(expression, matches[0][0]
    .replace('options.userDataDir || options.persist === true', 'options.userDataDir || (options.persist === true')
    .replace('"steel-chrome");', '"steel-chrome"));'));
}

export function patchBrowserListenerCleanup(source) {
  const expression = /this\.browserInstance\?\.removeAllListeners\(\);/g;
  const matches = [...source.matchAll(expression)];
  if (matches.length !== 1) throw new Error('Expected exactly one reviewed Steel browser listener boundary');
  // Puppeteer 23.6 delegates the no-argument form to Symbol.dispose. Browser
  // overrides dispose with fire-and-forget close(), so Steel's subsequent
  // awaited close returns early and process.kill can preempt cookie flushing.
  return source.replace(expression, `for (const event of ["error", "close", "targetcreated", "targetchanged", "targetdestroyed", "disconnected"]) {
      this.browserInstance?.removeAllListeners(event);
    }`);
}

export function patchShutdownErrorPropagation(source) {
  const expression = /this\.browserInstance = null;\s*this\.shuttingDown = false;\s*}/g;
  const matches = [...source.matchAll(expression)];
  if (matches.length !== 1) throw new Error('Expected exactly one reviewed Steel shutdown error boundary');
  return source.replace(expression, `this.browserInstance = null;
      this.shuttingDown = false;
      throw error;
    }`);
}

export function patchManualSessionTracking(source) {
  const declaration = '#manuallyAttached = new Set();';
  const original = `    async _createSession(targetInfo, isAutoAttachEmulated = true) {
        if (!isAutoAttachEmulated) {
            this.#manuallyAttached.add(targetInfo.targetId);
        }
        const { sessionId } = await this.send('Target.attachToTarget', {
            targetId: targetInfo.targetId,
            flatten: true,
        });
        this.#manuallyAttached.delete(targetInfo.targetId);
        const session = this.#sessions.get(sessionId);
        if (!session) {
            throw new Error('CDPSession creation failed.');
        }
        return session;
    }`;
  if (source.split(declaration).length !== 2 || source.split(original).length !== 2) {
    throw new Error('Expected exactly one reviewed Puppeteer 23.6 manual-session boundary');
  }
  // Two manual attaches to the same target may overlap. Clearing a Set after
  // the first response misclassifies the second as auto-attached; detaching it
  // then removes the real page from ChromeTargetManager. Count outstanding
  // manual attaches across every caller and always release failed requests.
  return source.replace(declaration, '#manuallyAttached = new Map();').replace(original, `    async _createSession(targetInfo, isAutoAttachEmulated = true) {
        if (!isAutoAttachEmulated) {
            this.#manuallyAttached.set(targetInfo.targetId, (this.#manuallyAttached.get(targetInfo.targetId) ?? 0) + 1);
        }
        try {
            const { sessionId } = await this.send('Target.attachToTarget', {
                targetId: targetInfo.targetId,
                flatten: true,
            });
            const session = this.#sessions.get(sessionId);
            if (!session) {
                throw new Error('CDPSession creation failed.');
            }
            return session;
        } finally {
            if (!isAutoAttachEmulated) {
                const remaining = this.#manuallyAttached.get(targetInfo.targetId) - 1;
                if (remaining > 0) {
                    this.#manuallyAttached.set(targetInfo.targetId, remaining);
                } else {
                    this.#manuallyAttached.delete(targetInfo.targetId);
                }
            }
        }
    }`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = ['/app/api/src/services/session.service.ts', '/app/api/build/services/session.service.js'];
  // Validate both before touching either; the image build is all-or-nothing.
  const changes = files.map(path => [path, patchDirectorySelection(readFileSync(path, 'utf8'))]);
  for (const path of ['/app/api/src/services/cdp/cdp.service.ts', '/app/api/build/services/cdp/cdp.service.js']) {
    changes.push([path, patchShutdownErrorPropagation(patchBrowserListenerCleanup(readFileSync(path, 'utf8')))]);
  }
  const puppeteerRoot = '/app/node_modules/puppeteer-core';
  if (JSON.parse(readFileSync(`${puppeteerRoot}/package.json`, 'utf8')).version !== '23.6.0') {
    throw new Error('Expected reviewed Puppeteer 23.6.0');
  }
  for (const format of ['esm', 'cjs']) {
    const path = `${puppeteerRoot}/lib/${format}/puppeteer/cdp/Connection.js`;
    changes.push([path, patchManualSessionTracking(readFileSync(path, 'utf8'))]);
  }
  for (const [path, source] of changes) writeFileSync(path, source);
}
