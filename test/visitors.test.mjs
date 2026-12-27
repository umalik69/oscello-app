import test from 'node:test';
import assert from 'node:assert/strict';
import { claritySummary, clarityPages, pkDate } from '../src/visitors.js';

test('Clarity summary and trouble pages are read loosely', () => {
  const s = claritySummary([
    { metricName: 'Traffic', information: [{ totalSessionCount: '120', totalBotSessionCount: '3' }] },
    { metricName: 'ScrollDepth', information: [{ averageScrollDepth: 54.2 }] },
    { metricName: 'RageClickCount', information: [{ sessionsCount: '4' }] },
  ]);
  assert.equal(s.sessions, 120);
  assert.equal(s.scroll, 54.2);
  assert.equal(s.rage, 4);
  assert.equal(s.dead, null);
  const p = clarityPages([
    { metricName: 'Traffic', information: [{ Url: 'https://oscello.com/cart', totalSessionCount: '30' }, { Url: 'https://oscello.com/', totalSessionCount: '90' }] },
    { metricName: 'RageClickCount', information: [{ Url: 'https://oscello.com/cart', sessionsCount: '5' }] },
  ]);
  assert.equal(p[0].path, '/cart');
  assert.equal(p[0].trouble, 5);
  assert.equal(pkDate(Date.UTC(2026, 11, 26, 20, 0)), '2026-12-27');
});
