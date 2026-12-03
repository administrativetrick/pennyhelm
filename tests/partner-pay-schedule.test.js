/**
 * Partner pay schedule (#16).
 *
 * The partner used to be monthly-only, and the Bills "By Paycheck" view always
 * paged by the primary user's paychecks even when filtered to the partner's
 * bills. These tests pin the resolver that decides whose schedule a bills view
 * follows, the legacy default (monthly, no anchor ⇒ fall back to the user),
 * and that the partner's own dates come out of generatePayDates at their
 * frequency rather than the user's.
 */

process.env.TZ = 'America/Los_Angeles';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    dependentPayFrequency,
    dependentPaySchedule,
    resolvePaySchedule,
    defaultPeriodLength,
    payPeriodNoun,
    PAY_FREQUENCIES,
} from '../js/services/pay-schedule-service.js';
import { generatePayDates, frequencyToMonthly, calculateMonthlyIncome } from '../js/services/financial-service.js';

const userSchedule = { startDate: '2026-01-02', frequency: 'biweekly' }; // Fridays

const legacyIncome = {
    user: { payAmount: 2000 },
    dependent: { payAmount: 3000, frequency: 'monthly', employed: true },
};

const partnerIncome = {
    user: { payAmount: 2000 },
    dependent: { payAmount: 1500, frequency: 'biweekly', payStartDate: '2026-01-08', employed: true }, // Thursdays, offset a week
};

describe('dependentPayFrequency', () => {
    test('defaults to monthly for legacy records', () => {
        assert.equal(dependentPayFrequency({ dependent: { payAmount: 3000 } }), 'monthly');
        assert.equal(dependentPayFrequency({}), 'monthly');
        assert.equal(dependentPayFrequency(null), 'monthly');
    });

    test('rejects unknown frequencies instead of passing them to the date generator', () => {
        assert.equal(dependentPayFrequency({ dependent: { frequency: 'fortnightly' } }), 'monthly');
    });

    test('accepts every supported frequency', () => {
        for (const f of PAY_FREQUENCIES) {
            assert.equal(dependentPayFrequency({ dependent: { frequency: f } }), f);
        }
    });
});

describe('dependentPaySchedule', () => {
    test('is null without an anchor date (frequency alone cannot place paydays)', () => {
        assert.equal(dependentPaySchedule(legacyIncome), null);
        assert.equal(dependentPaySchedule({ dependent: { frequency: 'weekly', payStartDate: '' } }), null);
        assert.equal(dependentPaySchedule({ dependent: { frequency: 'weekly', payStartDate: 'not-a-date' } }), null);
    });

    test('returns the generatePayDates shape when anchored', () => {
        assert.deepEqual(dependentPaySchedule(partnerIncome), { startDate: '2026-01-08', frequency: 'biweekly' });
    });
});

describe('resolvePaySchedule', () => {
    test('All and user views always use the user schedule', () => {
        for (const filter of ['all', 'user']) {
            const r = resolvePaySchedule(filter, userSchedule, partnerIncome, true);
            assert.equal(r.owner, 'user');
            assert.equal(r.fallback, false);
            assert.deepEqual(r.schedule, userSchedule);
        }
    });

    test('partner view uses the partner schedule when one is set', () => {
        const r = resolvePaySchedule('dependent', userSchedule, partnerIncome, true);
        assert.equal(r.owner, 'dependent');
        assert.equal(r.fallback, false);
        assert.deepEqual(r.schedule, { startDate: '2026-01-08', frequency: 'biweekly' });
    });

    test('partner view falls back to the user schedule, flagged, when the partner has no anchor', () => {
        const r = resolvePaySchedule('dependent', userSchedule, legacyIncome, true);
        assert.equal(r.owner, 'user');
        assert.equal(r.fallback, true);
        assert.deepEqual(r.schedule, userSchedule);
    });

    test('partner view with partner tracking disabled is just the user schedule', () => {
        const r = resolvePaySchedule('dependent', userSchedule, partnerIncome, false);
        assert.equal(r.owner, 'user');
        assert.equal(r.fallback, false);
    });
});

describe('partner pay dates follow the partner, not the user', () => {
    test('a biweekly partner anchored on a Thursday pays on Thursdays, not the user Fridays', () => {
        const dep = generatePayDates(dependentPaySchedule(partnerIncome), '2026-03-01', '2026-03-31');
        const user = generatePayDates(userSchedule, '2026-03-01', '2026-03-31');
        assert.ok(dep.length >= 2);
        assert.ok(dep.every(d => d.getDay() === 4), 'partner paydays should all be Thursdays');
        assert.ok(user.every(d => d.getDay() === 5), 'user paydays should all be Fridays');
        const depKeys = new Set(dep.map(d => d.toDateString()));
        assert.ok(user.every(d => !depKeys.has(d.toDateString())), 'the two schedules must not coincide');
    });

    test('a monthly partner yields one payday a month on the anchor day', () => {
        const income = { dependent: { frequency: 'monthly', payStartDate: '2026-01-15' } };
        const dates = generatePayDates(dependentPaySchedule(income), '2026-01-01', '2026-06-30');
        assert.deepEqual(dates.map(d => `${d.getMonth() + 1}/${d.getDate()}`), ['1/15', '2/15', '3/15', '4/15', '5/15', '6/15']);
    });

    test('a weekly partner gets seven-day periods when the last payday in range has no successor', () => {
        assert.equal(defaultPeriodLength('weekly'), 7);
        assert.equal(defaultPeriodLength('biweekly'), 14);
        assert.equal(defaultPeriodLength('semimonthly'), 15);
        assert.equal(defaultPeriodLength('monthly'), 30);
        assert.equal(defaultPeriodLength(undefined), 14, 'unknown ⇒ the historical biweekly default');
    });
});

describe('partner pay amount is per paycheck at their frequency', () => {
    test('legacy monthly records keep meaning the same monthly figure', () => {
        assert.equal(frequencyToMonthly(3000, dependentPayFrequency(legacyIncome)), 3000);
        assert.equal(calculateMonthlyIncome(legacyIncome, [], userSchedule).depMonthlyPay, 3000);
    });

    test('a biweekly partner paycheck rolls up to 26/12 of itself per month', () => {
        const monthly = frequencyToMonthly(1500, dependentPayFrequency(partnerIncome));
        assert.ok(Math.abs(monthly - 1500 * 26 / 12) < 0.01, `got ${monthly}`);
        assert.ok(Math.abs(calculateMonthlyIncome(partnerIncome, [], userSchedule).depMonthlyPay - monthly) < 0.01);
    });

    test('labels the amount by the right period noun', () => {
        assert.equal(payPeriodNoun('weekly'), 'week');
        assert.equal(payPeriodNoun('biweekly'), 'check');
        assert.equal(payPeriodNoun('semimonthly'), 'check');
        assert.equal(payPeriodNoun('monthly'), 'month');
    });
});
