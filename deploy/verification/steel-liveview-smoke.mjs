// Run only inside a disposable Steel container with no network or shared volumes.
// Every session and page below belongs to the local synthetic fixture.
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import puppeteer from '/app/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';

if (process.env.HERMES_STEEL_ISOLATED_CANARY !== 'true') throw new Error('Isolated canary required');
const require = createRequire('/app/package.json');
const WebSocket = require('ws');
const server = http.createServer((_request, response) => response.writeHead(200, {'Content-Type':'text/html'}).end(
  '<title>Hermes isolated live-view fixture</title><h1 id="marker">retained page</h1><button onclick="this.textContent=Number(this.textContent)+1">0</button>',
));
await new Promise(resolve => server.listen(8089, '127.0.0.1', resolve));
const report = { provider:'pinned Steel', cases:[], failures:[] };
const sockets = new Set();
let browser;
let sessionId;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:3000${path}`, {
    method:body === undefined ? 'GET':'POST', headers:{'Content-Type':'application/json'},
    ...(body === undefined ? {} : {body:JSON.stringify(body)}), signal:AbortSignal.timeout(30000),
  });
  assert.equal(response.status, 200, `Unexpected Steel API status for ${path.replace(/[0-9a-f-]{36}/g, '<fixture>')}`);
  return response.json();
}
function record(name, passed, detail) {
  report.cases.push({name, passed, ...detail});
  if (!passed) report.failures.push(name);
}
async function cast(pageId) {
  const socket = new WebSocket(`ws://127.0.0.1:3000/v1/sessions/cast?pageId=${encodeURIComponent(pageId)}`);
  sockets.add(socket);
  const state = {unexpectedClose:false, error:false, closing:false};
  socket.on('close', () => { if (!state.closing) state.unexpectedClose = true; });
  socket.on('error', () => { state.error = true; });
  const frame = await nextFrame(socket);
  return {socket, frame, state};
}
async function nextFrame(socket, previous = null) {
  return new Promise(resolve => {
    const timer = setTimeout(() => done(null), 10000);
    const done = value => { clearTimeout(timer); resolve(value); };
    socket.on('message', bytes => {
      try { const frame = JSON.parse(bytes.toString()); if (typeof frame.data === 'string' && frame.data !== previous) done(frame.data); }
      catch { /* A malformed frame must not pass the test. */ }
    });
    socket.once('error', () => done(null));
    socket.once('close', () => done(null));
  });
}
async function closeCast(socket) {
  if (socket.readyState === WebSocket.CLOSED) { sockets.delete(socket); return; }
  await new Promise(resolve => {
    const timer = setTimeout(() => { socket.terminate(); resolve(); }, 2000);
    socket.once('close', () => { clearTimeout(timer); resolve(); });
    socket.close();
  });
  sockets.delete(socket);
}
try {
  sessionId = randomUUID();
  const session = await api('/v1/sessions', {sessionId, userDataDir:`/tmp/hermes-liveview-fixture/${sessionId}`, persist:false, headless:true});
  assert.equal(session.id, sessionId);
  const version = await fetch('http://127.0.0.1:9222/json/version').then(response => response.json());
  browser = await puppeteer.connect({browserWSEndpoint:version.webSocketDebuggerUrl});
  const page = (await browser.pages())[0] ?? await browser.newPage();
  await page.goto('http://127.0.0.1:8089/', {waitUntil:'domcontentloaded'});
  const pageId = page.target()._targetId;
  async function details(label) {
    // Steel's endpoint internally exports session state. Only page count/id
    // enter the report; no fixture storage or session payload is emitted.
    const result = await api(`/v1/sessions/${sessionId}/live-details`);
    const pages = Array.isArray(result.pages) ? result.pages : [];
    record(label, pages.length === 1 && pages[0].id === pageId, {page_count:pages.length, expected_page_present:pages.some(item => item.id === pageId)});
  }
  for (let index = 0; index < 4; index++) await details(`repeated_read_${index + 1}`);
  for (let round = 0; round < 3; round++) {
    await Promise.all([details(`concurrent_${round + 1}_a`), details(`concurrent_${round + 1}_b`)]);
  }
  record('independent_cdp_page_retained', (await browser.pages()).some(item => item.target()._targetId === pageId)
    && await page.$eval('#marker', element => element.textContent) === 'retained page');
  // A broken baseline has already lost Steel's registry. Avoid creating a
  // hanging cast connection, while still reporting the authoritative CDP page.
  if (report.failures.length === 0) {
    async function validJpeg(data) {
      if (typeof data !== 'string') return false;
      const bytes = Buffer.from(data, 'base64');
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return false;
      return page.evaluate(async base64 => {
        const image = new Image(); image.src = `data:image/jpeg;base64,${base64}`;
        try { await image.decode(); return image.naturalWidth > 0 && image.naturalHeight > 0; }
        catch { return false; }
      }, data);
    }
    for (let index = 0; index < 3; index++) {
      const {socket, frame, state} = await cast(pageId);
      record(`cast_${index + 1}_jpeg_frame`, await validJpeg(frame));
      await Promise.all([details(`cast_${index + 1}_concurrent_a`), details(`cast_${index + 1}_concurrent_b`)]);
      record(`cast_${index + 1}_remains_open`, socket.readyState === WebSocket.OPEN && !state.unexpectedClose && !state.error);
      const subsequent = nextFrame(socket, frame);
      await page.evaluate(round => { document.body.style.backgroundColor = ['#ffeeee','#eeffee','#eeeeff'][round]; }, index);
      record(`cast_${index + 1}_updated_jpeg_frame`, await validJpeg(await subsequent)
        && socket.readyState === WebSocket.OPEN && !state.unexpectedClose && !state.error);
      state.closing = true;
      await closeCast(socket);
      await delay(100);
      await details(`cast_${index + 1}_after_disconnect`);
    }
  }
  await page.click('button');
  record('original_page_input_still_works', await page.$eval('button', element => element.textContent) === '1');
} catch (error) {
  report.failures.push('unexpected_test_error');
  // Error details can contain CDP URLs; keep the machine report bounded.
  report.error_type = error?.constructor?.name ?? 'Error';
} finally {
  for (const socket of sockets) await closeCast(socket);
  await browser?.disconnect();
  if (sessionId) {
    try { await api(`/v1/sessions/${sessionId}/release`, {}); }
    catch { report.failures.push('fixture_session_release_failed'); }
  }
  await new Promise(resolve => server.close(resolve));
}
report.result = report.failures.length === 0 ? 'passed':'failed';
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
process.exitCode = report.failures.length === 0 ? 0:1;
