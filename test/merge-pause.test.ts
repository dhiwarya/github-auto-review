import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { Db } from '../src/db.ts';
import { MergePause } from '../src/jobs/merge-pause.ts';

test('the auto-merge pause survives reopening the database until the owner continues', (t) => {
  const at = '2026-01-01T00:00:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
  const dir = fs.mkdtempSync('.merge-pause-test-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const db = new Db(dir);
  try {
    const pause = new MergePause(db);
    assert.equal(pause.paused(), null);
    pause.set(true, '@owner');
    t.mock.timers.setTime(Date.parse(at) + 1000);
    pause.set(true, '@owner');
  } finally {
    db.sql.close();
  }

  const reopened = new Db(dir);
  try {
    const restored = new MergePause(reopened);
    assert.deepEqual(restored.paused(), { at, by: '@owner' });
    restored.set(false, '@owner');
    assert.equal(restored.paused(), null);
  } finally {
    reopened.sql.close();
  }
});
