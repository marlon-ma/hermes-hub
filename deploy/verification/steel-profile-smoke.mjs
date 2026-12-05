// Run ONLY inside a disposable, network-isolated Steel canary. All identities
// and cookies belong to this in-process fixture; no external login is used.
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import puppeteer from '/app/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';

if (process.env.HERMES_STEEL_ISOLATED_CANARY !== 'true') throw new Error('An explicitly isolated canary is required');
const app = http.createServer(async (request, response) => {
  if (request.method === 'POST' && request.url === '/login') {
    let body = ''; for await (const part of request) body += part;
    const account = new URLSearchParams(body).get('account');
    if (!['fixture-a','fixture-b','fixture-temporary'].includes(account)) { response.writeHead(400).end(); return; }
    response.writeHead(303, { 'Set-Cookie': `fixture_login=${account}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600`, Location:'/' }).end(); return;
  }
  const account = /(?:^|;\s*)fixture_login=([^;]+)/.exec(request.headers.cookie || '')?.[1];
  response.writeHead(200, {'Content-Type':'text/html'}).end(`<h1>${account ? `Signed in as ${account}` : 'Signed out'}</h1><form action="/login" method="post"><label>Test account <input name="account"></label><button>Sign in</button></form>`);
});
await new Promise(resolve => app.listen(8089, '127.0.0.1', resolve));
const report = { provider:'pinned Steel 0.5.2', fixture:'loopback HTTP form and HttpOnly cookie', assertions:[], sessions:[] };
let active;
async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:3000${path}`, { method: body === undefined ? 'GET':'POST', headers:{'Content-Type':'application/json'}, ...(body === undefined ? {} : {body:JSON.stringify(body)}), signal:AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Steel ${path} returned ${response.status}`);
  return response.json();
}
async function open(profile, persist) {
  const id = randomUUID();
  const session = await api('/v1/sessions', { sessionId:id, userDataDir:profile, persist, headless:true });
  assert.equal(session.id, id);
  const directories = readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
    try { return readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(arg => arg.startsWith('--user-data-dir=')).map(arg => arg.slice('--user-data-dir='.length)); }
    catch { return []; }
  });
  assert.deepEqual([...new Set(directories)], [profile], 'Chrome must use the exact requested profile directory');
  const version = await fetch('http://127.0.0.1:9222/json/version').then(r => r.json());
  const browser = await puppeteer.connect({ browserWSEndpoint:version.webSocketDebuggerUrl });
  const pages = await browser.pages();
  const page = pages[0] ?? await browser.newPage();
  active = { id, browser, page };
  report.sessions.push({ id, profile, persist });
  await page.goto('http://127.0.0.1:8089/', {waitUntil:'domcontentloaded'});
  return page;
}
async function heading(page) { return page.$eval('h1', node => node.textContent); }
async function signIn(page, account) {
  await page.type('input[name=account]', account);
  await Promise.all([page.waitForNavigation({waitUntil:'domcontentloaded'}), page.click('button')]);
  assert.equal(await heading(page), `Signed in as ${account}`);
}
async function release() {
  if (!active) return;
  const { id, browser } = active; active = undefined;
  await browser.disconnect();
  await api(`/v1/sessions/${id}/release`, {});
}
try {
  let page = await open('/data/profiles/fixture-account-a', true);
  assert.equal(await heading(page), 'Signed out');
  await signIn(page, 'fixture-a'); await release();
  page = await open('/data/profiles/fixture-account-b', true);
  assert.equal(await heading(page), 'Signed out', 'Profile B must not inherit profile A login');
  report.assertions.push('different profiles do not share login');
  await signIn(page, 'fixture-b'); await release();
  page = await open('/data/profiles/fixture-account-a', true);
  assert.equal(await heading(page), 'Signed in as fixture-a', 'Reopening profile A must restore its own login');
  report.assertions.push('persistent profile restores its own login after release/recreate'); await release();
  page = await open('/data/profiles/fixture-account-b', true);
  assert.equal(await heading(page), 'Signed in as fixture-b', 'Profile B must also restore its own login');
  report.assertions.push('second persistent profile restores independently'); await release();
  page = await open(`/tmp/hermes-browser-sessions/${randomUUID()}`, false);
  assert.equal(await heading(page), 'Signed out');
  await signIn(page, 'fixture-temporary'); await release();
  page = await open(`/tmp/hermes-browser-sessions/${randomUUID()}`, false);
  assert.equal(await heading(page), 'Signed out', 'A new temporary session must start signed out');
  report.assertions.push('temporary sessions do not inherit login'); await release();
  process.stdout.write(JSON.stringify({ ...report, result:'passed' }, null, 2) + '\n');
} finally {
  await release(); app.close();
}
