/**
 * One-time + custom-interval bill recurrence (issue #13).
 * Synthetic bills only. Exercises the canonical expansion in
 * financial-service and the month-total/monthly-equivalent paths.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fin = require('../functions/shared/financial-service.cjs');

const range = (y1, m1, d1, y2, m2, d2) => [new Date(y1, m1, d1), new Date(y2, m2, d2, 23, 59, 59)];

describe('one-time bills', () => {
    const bill = { id: 'ot1', name: 'Wedding gift', amount: 200, frequency: 'one-time', anchorDate: '2026-09-15', dueDay: 15 };

    test('occurs exactly once, in its month', () => {
        const occ = fin.expandBillOccurrences(bill, ...range(2026, 8, 1, 2026, 8, 30));
        assert.equal(occ.length, 1);
        assert.equal(occ[0]._occurrenceDate.getDate(), 15);
        assert.equal(occ[0]._occurrenceKey, 'ot1_once');
    });
    test('absent outside its month (before and after)', () => {
        assert.equal(fin.expandBillOccurrences(bill, ...range(2026, 7, 1, 2026, 7, 31)).length, 0);
        assert.equal(fin.expandBillOccurrences(bill, ...range(2026, 9, 1, 2026, 9, 31)).length, 0);
    });
    test('accepts dueDate as the API field name', () => {
        const apiBill = { ...bill, anchorDate: undefined, dueDate: '2026-09-15' };
        assert.equal(fin.expandBillOccurrences(apiBill, ...range(2026, 8, 1, 2026, 8, 30)).length, 1);
    });
    test('contributes 0 to the annualized monthly commitment', () => {
        assert.equal(fin.calculateBillMonthlyAmount(bill), 0);
    });
    test('counts in billTotalForMonth only in its month', () => {
        assert.equal(fin.billTotalForMonth([bill], 2026, 8), 200);
        assert.equal(fin.billTotalForMonth([bill], 2026, 9), 0);
    });
});

describe('custom interval — days/weeks', () => {
    test('every 10 days from anchor, phase preserved across months', () => {
        const bill = { id: 'c1', amount: 50, frequency: 'custom', interval: 10, intervalUnit: 'days', anchorDate: '2026-01-05' };
        const jan = fin.expandBillOccurrences(bill, ...range(2026, 0, 1, 2026, 0, 31));
        assert.deepEqual(jan.map((o) => o._occurrenceDate.getDate()), [5, 15, 25]);
        const feb = fin.expandBillOccurrences(bill, ...range(2026, 1, 1, 2026, 1, 28));
        assert.deepEqual(feb.map((o) => o._occurrenceDate.getDate()), [4, 14, 24]); // Jan 25 + 10
    });
    test('every 3 weeks steps 21 days', () => {
        const bill = { id: 'c2', amount: 90, frequency: 'custom', interval: 3, intervalUnit: 'weeks', anchorDate: '2026-03-02' };
        const mar = fin.expandBillOccurrences(bill, ...range(2026, 2, 1, 2026, 2, 31));
        assert.deepEqual(mar.map((o) => o._occurrenceDate.getDate()), [2, 23]);
    });
    test('nothing occurs before the anchor', () => {
        const bill = { id: 'c3', amount: 10, frequency: 'custom', interval: 7, intervalUnit: 'days', anchorDate: '2026-06-15' };
        const early = fin.expandBillOccurrences(bill, ...range(2026, 5, 1, 2026, 5, 14));
        assert.equal(early.length, 0);
    });
});

describe('custom interval — months/years', () => {
    test('every 3 months from anchor (quarterly), only anchor-phase months', () => {
        const bill = { id: 'c4', amount: 300, frequency: 'custom', interval: 3, intervalUnit: 'months', anchorDate: '2026-01-10' };
        assert.equal(fin.expandBillOccurrences(bill, ...range(2026, 3, 1, 2026, 3, 30)).length, 1);  // April
        assert.equal(fin.expandBillOccurrences(bill, ...range(2026, 4, 1, 2026, 4, 31)).length, 0);  // May
        assert.equal(fin.expandBillOccurrences(bill, ...range(2027, 0, 1, 2027, 0, 31)).length, 1);  // next Jan
    });
    test('clamps the day in short months (31st anchor → Feb 28)', () => {
        const bill = { id: 'c5', amount: 40, frequency: 'custom', interval: 1, intervalUnit: 'months', anchorDate: '2026-01-31' };
        const feb = fin.expandBillOccurrences(bill, ...range(2026, 1, 1, 2026, 1, 28));
        assert.equal(feb.length, 1);
        assert.equal(feb[0]._occurrenceDate.getDate(), 28);
    });
    test('every 2 years lands on the anniversary only', () => {
        const bill = { id: 'c6', amount: 500, frequency: 'custom', interval: 2, intervalUnit: 'years', anchorDate: '2026-05-20' };
        assert.equal(fin.expandBillOccurrences(bill, ...range(2027, 4, 1, 2027, 4, 31)).length, 0);
        assert.equal(fin.expandBillOccurrences(bill, ...range(2028, 4, 1, 2028, 4, 31)).length, 1);
    });
    test('monthly equivalents: every 2 months = amount/2; every 2 weeks ≈ biweekly', () => {
        const m2 = { amount: 100, frequency: 'custom', interval: 2, intervalUnit: 'months' };
        assert.equal(fin.calculateBillMonthlyAmount(m2), 50);
        const w2 = { amount: 100, frequency: 'custom', interval: 2, intervalUnit: 'weeks' };
        assert.ok(Math.abs(fin.calculateBillMonthlyAmount(w2) - 100 * 26 / 12) < 0.01);
    });
});
