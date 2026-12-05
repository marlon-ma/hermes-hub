import test from 'node:test';
import assert from 'node:assert/strict';
import { eventHistoryPage, parseEventHistoryQuery } from './browser-event-history.ts';

test('event cursor input is bounded and cannot inject a query', () => {
  assert.deepEqual(parseEventHistoryQuery(new URL('https://hub/api?after=23')), { after: '23', latest: false });
  assert.throws(() => parseEventHistoryQuery(new URL('https://hub/api?after=1,or(id.gt.0)')));
  assert.throws(() => parseEventHistoryQuery(new URL('https://hub/api?after=9223372036854775808')));
});

test('event history is sanitized and preserves short takeover followed by resume', () => {
  const page = eventHistoryPage([
    { id: '5', event_type: 'takeover', created_at: '2026-09-08T12:00:00.010Z', metadata: { token: 'secret' } },
    { id: '6', event_type: 'resumed', created_at: '2026-09-08T12:00:00.020Z', summary: 'private text' },
  ], { after: '4', latest: false });
  assert.deepEqual(page.events.map(event => event.event_type), ['takeover', 'resumed']);
  assert.equal(page.nextCursor, '6');
  assert.equal(page.hasMore, false);
  assert.doesNotMatch(JSON.stringify(page), /secret|private text/);
});

test('latest snapshot captures a boundary without returning historical content', () => {
  assert.deepEqual(eventHistoryPage([{ id: '9007199254740993', event_type: 'resumed', created_at: '2026-09-08T12:00:00Z' }], { after: '0', latest: true }),
    { events: [], nextCursor: '9007199254740993', hasMore: false });
});

test('pagination retains the final event and refuses unsafe rounded numeric ids', () => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ id: String(i + 1), event_type: 'navigation', created_at: '2026-09-08T12:00:00Z' }));
  const page = eventHistoryPage(rows, { after: '0', latest: false });
  assert.equal(page.events.length, 200); assert.equal(page.nextCursor, '200'); assert.equal(page.hasMore, true);
  assert.throws(() => eventHistoryPage([{ id: Number.MAX_SAFE_INTEGER + 1, event_type: 'takeover', created_at: '2026-09-08T12:00:00Z' }], { after: '0', latest: false }));
});

test('only atomic owner-control metadata becomes a control action', () => {
  const rows = [
    { id: '1', event_type: 'requested', created_at: '2026-09-08T12:00:00Z', metadata: { source: 'owner_control_rpc', action: 'takeover', token: 'secret' } },
    { id: '2', event_type: 'requested', created_at: '2026-09-08T12:00:00Z', metadata: { source: 'other', action: 'takeover' } },
  ];
  const page = eventHistoryPage(rows, { after: '0', latest: false });
  assert.equal(page.events[0].control_action, 'takeover');
  assert.equal(page.events[1].control_action, undefined);
  assert.doesNotMatch(JSON.stringify(page), /secret|metadata/);
});
