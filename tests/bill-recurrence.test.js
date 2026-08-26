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

// Regression guard: adding one-time/custom must never break the named
// frequencies. Each legacy schedule keeps producing its exact occurrences.
describe('legacy frequencies still work alongside one-time/custom', () => {
    test('biweekly (every other week): every 14 days on the weekday', () => {
        // dueDay 1 = Monday. August 2026 Mondays: 3, 10, 17, 24, 31.
        const bill = { id: 'l1', amount: 20, frequency: 'biweekly', dueDay: 1 };
        const aug = fin.expandBillOccurrences(bill, ...range(2026, 7, 1, 2026, 7, 31));
        assert.deepEqual(aug.map((o) => o._occurrenceDate.getDate()), [3, 17, 31]);
    });
    test('weekly: every week on the weekday', () => {
        const bill = { id: 'l2', amount: 10, frequency: 'weekly', dueDay: 5 }; // Fridays
        const aug = fin.expandBillOccurrences(bill, ...range(2026, 7, 1, 2026, 7, 31));
        assert.deepEqual(aug.map((o) => o._occurrenceDate.getDate()), [7, 14, 21, 28]);
    });
    test('semi-annual (every 6 months): due month and +6, once each', () => {
        const bill = { id: 'l3', amount: 600, frequency: 'semi-annual', dueDay: 15, dueMonth: 2 }; // Mar + Sep
        assert.equal(fin.billTotalForMonth([bill], 2026, 2), 600);
        assert.equal(fin.billTotalForMonth([bill], 2026, 8), 600);
        assert.equal(fin.billTotalForMonth([bill], 2026, 5), 0);
    });
    test('twice-monthly: first and last paycheck of the month', () => {
        const pay = [new Date(2026, 7, 7), new Date(2026, 7, 21)];
        const bill = { id: 'l4', amount: 400, frequency: 'twice-monthly', dueDay: 1 };
        const occ = fin.expandBillOccurrences(bill, ...range(2026, 7, 1, 2026, 7, 31), pay);
        assert.deepEqual(occ.map((o) => o._occurrenceDate.getDate()), [7, 21]);
    });
    test('per-paycheck: one occurrence per pay date', () => {
        const pay = [new Date(2026, 7, 7), new Date(2026, 7, 21)];
        const bill = { id: 'l5', amount: 50, frequency: 'per-paycheck', dueDay: 1 };
        const occ = fin.expandBillOccurrences(bill, ...range(2026, 7, 1, 2026, 7, 31), pay);
        assert.equal(occ.length, 2);
    });
    test('every-4-weeks: 28-day cycle from its anchor', () => {
        const bill = { id: 'l6', amount: 80, frequency: 'every-4-weeks', anchorDate: '2026-08-04', dueDay: 2 };
        const occ = fin.expandBillOccurrences(bill, ...range(2026, 7, 1, 2026, 8, 30));
        assert.deepEqual(occ.map((o) => `${o._occurrenceDate.getMonth() + 1}/${o._occurrenceDate.getDate()}`), ['8/4', '9/1', '9/29']);
    });
    test('every-2-months: anchor-parity months only', () => {
        const bill = { id: 'l7', amount: 120, frequency: 'every-2-months', dueDay: 10, dueMonth: 0 }; // Jan/Mar/May…
        assert.equal(fin.billTotalForMonth([bill], 2026, 6), 120); // July
        assert.equal(fin.billTotalForMonth([bill], 2026, 7), 0);   // August
    });
    test('monthly + yearly month totals unchanged', () => {
        const monthly = { id: 'l8', amount: 1000, frequency: 'monthly', dueDay: 1 };
        const yearly = { id: 'l9', amount: 240, frequency: 'yearly', dueDay: 5, dueMonth: 7 };
        assert.equal(fin.billTotalForMonth([monthly, yearly], 2026, 7), 1240);
        assert.equal(fin.billTotalForMonth([monthly, yearly], 2026, 8), 1000);
    });
    test('monthly equivalents for named frequencies are unchanged', () => {
        assert.ok(Math.abs(fin.calculateBillMonthlyAmount({ amount: 100, frequency: 'biweekly' }) - 100 * 26 / 12) < 0.01);
        assert.ok(Math.abs(fin.calculateBillMonthlyAmount({ amount: 600, frequency: 'semi-annual' }) - 100) < 0.01);
        assert.equal(fin.calculateBillMonthlyAmount({ amount: 400, frequency: 'twice-monthly' }), 800);
    });
});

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
