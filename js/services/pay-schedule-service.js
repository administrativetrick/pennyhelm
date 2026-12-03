/**
 * Pay-schedule resolution for the two paid people in a household.
 *
 * The primary user's schedule lives in `data.paySchedule` ({ startDate,
 * frequency }). The partner's lives on `income.dependent` as `frequency` +
 * `payStartDate`, so it travels with the rest of their income record. These
 * helpers turn either into the `{ startDate, frequency }` shape that
 * generatePayDates() consumes, and pick the right one for a bills view.
 *
 * Pure functions, no store access — see tests/partner-pay-schedule.test.js.
 */

export const PAY_FREQUENCIES = ['weekly', 'biweekly', 'semimonthly', 'monthly'];

export const PAY_FREQ_LABELS = {
    weekly: 'Weekly',
    biweekly: 'Biweekly (every 2 weeks)',
    semimonthly: 'Semi-Monthly (twice a month)',
    monthly: 'Monthly',
};

/** "per check" / "per month" wording for a pay amount at a given frequency. */
export function payPeriodNoun(frequency) {
    switch (frequency) {
        case 'weekly': return 'week';
        case 'monthly': return 'month';
        default: return 'check';
    }
}

/**
 * The partner's pay frequency, defaulting to monthly for records that predate
 * the frequency picker (their payAmount was always entered as a monthly figure).
 */
export function dependentPayFrequency(income) {
    const f = income?.dependent?.frequency;
    return PAY_FREQUENCIES.includes(f) ? f : 'monthly';
}

/**
 * The partner's schedule in generatePayDates() shape, or null when no anchor
 * date has been set (frequency alone can't place paydays on a calendar).
 */
export function dependentPaySchedule(income) {
    const startDate = income?.dependent?.payStartDate;
    if (!startDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(startDate))) return null;
    return { startDate: String(startDate), frequency: dependentPayFrequency(income) };
}

/**
 * Pick the schedule a bills view should page by.
 *
 * @param {'all'|'user'|'dependent'} ownerFilter — the Bills owner filter
 * @param {{startDate,frequency}} userSchedule — store.getPaySchedule()
 * @param {object} income — store.getIncome()
 * @param {boolean} depEnabled — store.isDependentEnabled()
 * @returns {{ schedule, owner: 'user'|'dependent', fallback: boolean }}
 *   `fallback` is true when the partner's bills are being viewed but the
 *   partner has no anchored schedule, so the user's is used instead.
 */
export function resolvePaySchedule(ownerFilter, userSchedule, income, depEnabled) {
    if (ownerFilter === 'dependent' && depEnabled) {
        const dep = dependentPaySchedule(income);
        if (dep) return { schedule: dep, owner: 'dependent', fallback: false };
        return { schedule: userSchedule, owner: 'user', fallback: true };
    }
    return { schedule: userSchedule, owner: 'user', fallback: false };
}

/**
 * Default length (in days) of the last pay period in a date list, when there is
 * no following payday to close it. Matches each frequency's cadence instead of
 * assuming biweekly.
 */
export function defaultPeriodLength(frequency) {
    switch (frequency) {
        case 'weekly': return 7;
        case 'semimonthly': return 15;
        case 'monthly': return 30;
        default: return 14;
    }
}
