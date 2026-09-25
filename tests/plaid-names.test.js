/**
 * disambiguatePlaidNames: Plaid reports sibling cards at one issuer under the
 * same official_name (Chase → two "Ultimate Rewards®"). Colliding names get a
 * last-4 mask suffix so accounts, debts and payment bills stay distinct.
 * Mirrors plaidDisplayNames() in functions/plaid.js.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';

import { disambiguatePlaidNames } from '../js/plaid.js';

describe('disambiguatePlaidNames', () => {
    test('unique names pass through untouched', () => {
        const names = disambiguatePlaidNames([
            { plaidAccountId: 'p1', name: 'Prime Visa', mask: '6175' },
            { plaidAccountId: 'p2', name: 'Southwest Rapid Rewards® Plus Credit Card', mask: '8692' },
        ]);
        assert.equal(names.p1, 'Prime Visa');
        assert.equal(names.p2, 'Southwest Rapid Rewards® Plus Credit Card');
    });

    test('colliding names within a batch get their mask appended', () => {
        const names = disambiguatePlaidNames([
            { plaidAccountId: 'p1', name: 'Ultimate Rewards®', mask: '7179' },
            { plaidAccountId: 'p2', name: 'Ultimate Rewards®', mask: '9236' },
            { plaidAccountId: 'p3', name: 'Prime Visa', mask: '6175' },
        ]);
        assert.equal(names.p1, 'Ultimate Rewards® ••7179');
        assert.equal(names.p2, 'Ultimate Rewards® ••9236');
        assert.equal(names.p3, 'Prime Visa');
    });

    test('collision is case-insensitive and needs a mask to resolve', () => {
        const names = disambiguatePlaidNames([
            { plaidAccountId: 'p1', name: 'Visa', mask: '1111' },
            { plaidAccountId: 'p2', name: 'VISA', mask: null },
        ]);
        assert.equal(names.p1, 'Visa ••1111');
        assert.equal(names.p2, 'VISA');
    });

    test('collides with a Plaid account already in the store (second item, same issuer)', () => {
        const existing = [
            { plaidAccountId: 'old', name: 'Ultimate Rewards® ••7179', type: 'credit' },
            { name: 'Manual card, no plaid id' },
        ];
        const names = disambiguatePlaidNames(
            [{ plaidAccountId: 'new', name: 'Ultimate Rewards®', mask: '9236' }],
            existing,
        );
        assert.equal(names.new, 'Ultimate Rewards® ••9236');
    });

    test('an existing entity for the SAME plaid account is not counted as a collision', () => {
        const names = disambiguatePlaidNames(
            [{ plaidAccountId: 'p1', name: 'Prime Visa', mask: '6175' }],
            [{ plaidAccountId: 'p1', name: 'Prime Visa' }],
        );
        assert.equal(names.p1, 'Prime Visa');
    });

    test('null-safe', () => {
        assert.deepEqual(disambiguatePlaidNames(undefined), {});
        assert.deepEqual(disambiguatePlaidNames([], undefined), {});
    });
});
