import test from 'node:test';
import assert from 'node:assert/strict';
import { addScriptsMarked, dailyCap, markingAllowance, scriptsMarkedToday } from '../server/services/usageLimit.ts';

const day1 = new Date('2026-12-31T10:00:00Z'), day2 = new Date('2027-01-01T00:00:01Z');

test('the daily cap defaults to 100 and can be set', () => {
  const was = process.env.MARKING_DAILY_SCRIPTS;
  delete process.env.MARKING_DAILY_SCRIPTS; assert.equal(dailyCap(), 100);
  process.env.MARKING_DAILY_SCRIPTS = '3'; assert.equal(dailyCap(), 3);
  process.env.MARKING_DAILY_SCRIPTS = 'nonsense'; assert.equal(dailyCap(), 100);
  if (was === undefined) delete process.env.MARKING_DAILY_SCRIPTS; else process.env.MARKING_DAILY_SCRIPTS = was;
});

test('an account is stopped at the cap, other accounts are not, and the next day starts again', async () => {
  process.env.MARKING_DAILY_SCRIPTS = '2';
  try {
    const a = `limit-a-${Date.now()}`, b = `limit-b-${Date.now()}`;
    assert.equal((await markingAllowance(a, day1)).allowed, true);
    await addScriptsMarked(a, 1, day1); assert.equal(await scriptsMarkedToday(a, day1), 1); assert.equal((await markingAllowance(a, day1)).allowed, true);
    await addScriptsMarked(a, 1, day1);
    const stopped = await markingAllowance(a, day1);
    assert.equal(stopped.allowed, false); assert.match(stopped.message ?? '', /daily limit/); assert.equal(stopped.used, 2);
    assert.equal((await markingAllowance(b, day1)).allowed, true, 'another account is not affected');
    assert.equal((await markingAllowance(a, day2)).allowed, true, 'a new day starts at zero');
  } finally { delete process.env.MARKING_DAILY_SCRIPTS; }
});
