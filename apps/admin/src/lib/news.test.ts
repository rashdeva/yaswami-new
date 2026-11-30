import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverySummary, SCREEN_OPTIONS } from './news.ts';

test('новости: итог рассылки называет только то, что было', () => {
  assert.equal(deliverySummary({ delivered: 3, failed: 0, skipped: 0, queued: 0, audience_count: 3 }), 'дошло 3 из 3');
  assert.equal(
    deliverySummary({ delivered: 30, failed: 2, skipped: 5, queued: 3, audience_count: 40 }),
    'дошло 30 из 40, в очереди 3, не дошло 2, не отправляли 5 — выключили новости или не открывали бота',
  );
  assert.ok(SCREEN_OPTIONS.some(([key]) => key === 'people'));
});
