/**
 * EntityLinker — manages bidirectional relationships between Accounts, Debts, and Bills.
 *
 * Extracted from Store to separate entity-relationship logic from data persistence.
 * All methods operate on the data object passed in; the linker holds no data state.
 */

let _syncing = false;

// ─── Lookup helpers ──────────────────────────────

export function findDebtByLinkedAccountId(accountId, debts) {
    return (debts || []).find(d => d.linkedAccountId === accountId);
}

export function findAccountByLinkedDebtId(debtId, accounts) {
    return (accounts || []).find(a => a.linkedDebtId === debtId);
}

export function findBillByLinkedDebtId(debtId, bills) {
    return (bills || []).find(b => b.linkedDebtId === debtId);
}

export function debtCategoryForBill(debtType) {
    const map = {
        'credit-card': 'Credit Card',
        'mortgage': 'Mortgage',
        'auto-loan': 'Car',
        'student-loan': 'Loan',
        'personal-loan': 'Loan',
        'equipment-loan': 'Loan',
        'medical': 'Medical',
        'other': 'Debt Payment'
    };
    return map[debtType] || 'Debt Payment';
}

// ─── Matching helpers (shared by sync + migration) ─

// Strip the suffixes we add ourselves so "Chase Visa Payment", "Chase Visa Card"
// and "Chase Visa" all compare equal. Also drops a trailing "••1234" mask.
export function normalizeEntityName(name) {
    let s = (name || '').toLowerCase().trim();
    // Two passes so "Sapphire (…9236) Payment" sheds the suffix, then the mask.
    for (let pass = 0; pass < 2; pass++) {
        s = s
            .replace(/\s*(?:••|\*+)\s*\d{4}\s*$/, '')
            .replace(/\s*\(\s*(?:\.{3}|…)?\s*\d{4}\s*\)\s*$/, '')
            .replace(/\s+payment$/, '')
            .replace(/\s+card$/, '')
            .replace(/\s+account$/, '')
            .trim();
    }
    return s;
}

// Bills for credit-card debts have carried two spellings of the category over
// time ('Credit Card' from the linker, 'credit-card-payment' after category
// unification). Treat both as the same thing.
export function isCreditCardBillCategory(category) {
    const c = (category || '').toLowerCase().trim();
    return c === 'credit card' || c === 'credit-card-payment' || c === 'credit card payment';
}

// Last-4 mask for a debt: its own plaidMask, or the linked account's.
function maskForDebt(debt, data) {
    if (debt.plaidMask) return String(debt.plaidMask);
    const acct = debt.linkedAccountId ? (data.accounts || []).find(a => a.id === debt.linkedAccountId) : null;
    return acct && acct.plaidMask ? String(acct.plaidMask) : null;
}

/**
 * Find an UNLINKED bill that already represents this debt, so the sync can
 * adopt it instead of creating a second bill for the same card.
 *
 * Matches, in order of confidence:
 *   1. the bill name carries the card's last-4 mask ("Visa ••1234 Payment")
 *   2. normalized bill name equals normalized debt name
 *   3. normalized bill name equals the linked account's normalized name
 */
export function findExistingBillForDebt(debt, data) {
    const bills = (data.bills || []).filter(b => !b.linkedDebtId);
    if (!bills.length) return null;

    const mask = maskForDebt(debt, data);
    if (mask) {
        const byMask = bills.find(b => new RegExp(`(?:^|\\D)${mask}(?:\\D|$)`).test(b.name || ''));
        if (byMask) return byMask;
    }

    const targets = new Set([normalizeEntityName(debt.name)]);
    const acct = debt.linkedAccountId ? (data.accounts || []).find(a => a.id === debt.linkedAccountId) : null;
    if (acct) targets.add(normalizeEntityName(acct.name));
    targets.delete('');
    if (!targets.size) return null;

    return bills.find(b => targets.has(normalizeEntityName(b.name))) || null;
}

// Day-of-month from an ISO date ("2026-10-10" → 10). Null when unparseable.
export function dueDayFromDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    if (!m) return null;
    const day = parseInt(m[3], 10);
    return day >= 1 && day <= 31 ? day : null;
}

// ─── Sync: Account → Debt + Bill ──────────────────

export function syncFromAccount(account, data, save) {
    if (_syncing) return;
    _syncing = true;
    try {
        if (!data.debts) data.debts = [];
        if (!data.bills) data.bills = [];

        const debtConfigs = {
            'credit':      { type: 'credit-card',    suffix: '' },
            'property':    { type: 'mortgage',        suffix: ' Mortgage' },
            'vehicle':     { type: 'auto-loan',       suffix: ' Auto Loan' },
            'equipment':   { type: 'equipment-loan',  suffix: ' Loan' },
            'other-asset': { type: 'other',           suffix: ' Loan' },
        };

        const config = debtConfigs[account.type];
        if (!config) return;

        // For non-credit types, only sync if amountOwed > 0
        if (account.type !== 'credit' && !(account.amountOwed > 0)) return;

        const balance = account.type === 'credit' ? account.balance : account.amountOwed;
        let debt = account.linkedDebtId ? data.debts.find(d => d.id === account.linkedDebtId) : null;

        if (!debt) {
            debt = {
                id: crypto.randomUUID(),
                name: account.name + config.suffix,
                type: config.type,
                currentBalance: balance,
                originalBalance: balance,
                interestRate: account._interestRate || 0,
                minimumPayment: account._minimumPayment || 0,
                linkedAccountId: account.id,
                createdDate: new Date().toISOString(),
                notes: ''
            };
            data.debts.push(debt);
            account.linkedDebtId = debt.id;
        } else {
            debt.currentBalance = balance;
            if (account.type === 'credit') {
                debt.name = account.name;
                if (account._interestRate !== undefined) debt.interestRate = account._interestRate;
                if (account._minimumPayment !== undefined) debt.minimumPayment = account._minimumPayment;
                if (debt.chargeCard) debt.minimumPayment = account.balance;
            }
        }

        // Clean transient fields (credit accounts only)
        delete account._interestRate;
        delete account._minimumPayment;

        syncDebtToBill(debt, data);
        save();
    } finally {
        _syncing = false;
    }
}

// ─── Sync: Debt → Account + Bill ──────────────────

export function syncFromDebt(debt, data, save) {
    if (_syncing) return;
    _syncing = true;
    try {
        if (!data.accounts) data.accounts = [];
        if (!data.bills) data.bills = [];

        // Handle transient _linkedAccountId (manual linking from form)
        if (debt._linkedAccountId) {
            const targetAccount = data.accounts.find(a => a.id === debt._linkedAccountId);
            if (targetAccount) {
                if (debt.linkedAccountId && debt.linkedAccountId !== targetAccount.id) {
                    const oldAccount = data.accounts.find(a => a.id === debt.linkedAccountId);
                    if (oldAccount) oldAccount.linkedDebtId = null;
                }
                targetAccount.linkedDebtId = debt.id;
                debt.linkedAccountId = targetAccount.id;
                if (targetAccount.type === 'property' || targetAccount.type === 'vehicle' || targetAccount.type === 'equipment' || targetAccount.type === 'other-asset') {
                    targetAccount.amountOwed = debt.currentBalance;
                } else if (targetAccount.type === 'credit') {
                    targetAccount.balance = debt.currentBalance;
                }
                targetAccount.lastUpdated = new Date().toISOString();
            }
            delete debt._linkedAccountId;
        } else if (debt._unlinkAccount) {
            if (debt.linkedAccountId) {
                const oldAccount = data.accounts.find(a => a.id === debt.linkedAccountId);
                if (oldAccount) oldAccount.linkedDebtId = null;
                debt.linkedAccountId = null;
            }
            delete debt._unlinkAccount;
        } else if (debt.type === 'credit-card') {
            let account = debt.linkedAccountId ? data.accounts.find(a => a.id === debt.linkedAccountId) : null;
            if (!account) {
                account = {
                    id: crypto.randomUUID(),
                    name: debt.name,
                    type: 'credit',
                    balance: debt.currentBalance,
                    linkedDebtId: debt.id,
                    lastUpdated: new Date().toISOString()
                };
                data.accounts.push(account);
                debt.linkedAccountId = account.id;
            } else {
                account.balance = debt.currentBalance;
                account.name = debt.name;
                account.lastUpdated = new Date().toISOString();
            }
        } else if (debt.type === 'mortgage') {
            let account = debt.linkedAccountId ? data.accounts.find(a => a.id === debt.linkedAccountId) : null;
            if (account && account.type === 'property') {
                account.amountOwed = debt.currentBalance;
                account.lastUpdated = new Date().toISOString();
            }
        } else if (debt.type === 'auto-loan') {
            let account = debt.linkedAccountId ? data.accounts.find(a => a.id === debt.linkedAccountId) : null;
            if (account && account.type === 'vehicle') {
                account.amountOwed = debt.currentBalance;
                account.lastUpdated = new Date().toISOString();
            }
        } else if (debt.type === 'equipment-loan') {
            let account = debt.linkedAccountId ? data.accounts.find(a => a.id === debt.linkedAccountId) : null;
            if (account && account.type === 'equipment') {
                account.amountOwed = debt.currentBalance;
                account.lastUpdated = new Date().toISOString();
            }
        }

        if (debt.chargeCard) debt.minimumPayment = debt.currentBalance;

        syncDebtToBill(debt, data);
        save();
    } finally {
        _syncing = false;
    }
}

// ─── Sync: Debt minimum payment → linked Bill ─────

export function syncDebtToBill(debt, data) {
    if (!data.bills) data.bills = [];
    let bill = findBillByLinkedDebtId(debt.id, data.bills);

    if (debt._linkedBillId) {
        const targetBill = data.bills.find(b => b.id === debt._linkedBillId);
        if (targetBill) {
            if (bill && bill.id !== targetBill.id) {
                bill.linkedDebtId = null;
            }
            targetBill.linkedDebtId = debt.id;
            targetBill.amount = debt.minimumPayment || targetBill.amount;
            bill = targetBill;
        }
        delete debt._linkedBillId;
    } else if (debt._unlinkBill) {
        if (bill) bill.linkedDebtId = null;
        delete debt._unlinkBill;
        return;
    }

    if (debt.minimumPayment > 0) {
        if (!bill) {
            // Adopt a bill the user already entered for this card rather than
            // minting a second one ("Chase Sapphire Payment" + "Sapphire Payment").
            const existing = findExistingBillForDebt(debt, data);
            if (existing) {
                existing.linkedDebtId = debt.id;
                existing.amount = debt.minimumPayment;
                bill = existing;
            } else {
                bill = buildBillForDebt(debt, data);
                data.bills.push(bill);
            }
        } else {
            bill.amount = debt.minimumPayment;
        }
    } else if (bill && debt.chargeCard) {
        // Charge cards are paid in full: the bill tracks the balance, even to 0.
        bill.amount = 0;
    }
    // A linked bill whose minimum dropped to 0 (statement paid, or Plaid
    // between statements) is KEPT at its last amount. Deleting it made card
    // bills flicker in and out every cycle and lose their paid history.
}

// Build the auto-synced payment bill for a debt. Due day comes from the
// lender's next-payment date when we have one, else the 25th.
function buildBillForDebt(debt, data) {
    const checkingAcct = (data.accounts || []).find(a => a.type === 'checking');
    return {
        id: crypto.randomUUID(),
        name: debt.name + ' Payment',
        amount: debt.minimumPayment,
        category: debtCategoryForBill(debt.type),
        dueDay: dueDayFromDate(debt.nextPaymentDueDate) || 25,
        frequency: 'monthly',
        paymentSource: checkingAcct ? checkingAcct.name : 'Checking Account',
        frozen: false,
        autoPay: false,
        linkedDebtId: debt.id,
        notes: 'Auto-synced from debt'
    };
}

// ─── Sync: Bill → Debt ───────────────────────────

export function syncFromBill(bill, data, save) {
    if (_syncing || !bill.linkedDebtId) return;
    _syncing = true;
    try {
        const debt = (data.debts || []).find(d => d.id === bill.linkedDebtId);
        if (debt) {
            debt.minimumPayment = bill.amount;
            save();
        }
    } finally {
        _syncing = false;
    }
}

// ─── Cascade Deletes ──────────────────────────────

export function syncDeleteAccount(accountId, data) {
    if (_syncing) return;
    _syncing = true;
    try {
        const account = (data.accounts || []).find(a => a.id === accountId);
        if (!account || !account.linkedDebtId) return;

        const debtId = account.linkedDebtId;
        const bill = findBillByLinkedDebtId(debtId, data.bills);
        if (bill) {
            data.bills = data.bills.filter(b => b.id !== bill.id);
        }
        data.debts = (data.debts || []).filter(d => d.id !== debtId);
    } finally {
        _syncing = false;
    }
}

export function syncDeleteDebt(debtId, data) {
    if (_syncing) return;
    _syncing = true;
    try {
        const debt = (data.debts || []).find(d => d.id === debtId);

        const bill = findBillByLinkedDebtId(debtId, data.bills);
        if (bill) {
            data.bills = data.bills.filter(b => b.id !== bill.id);
        }

        if (debt && debt.linkedAccountId) {
            data.accounts = (data.accounts || []).filter(a => a.id !== debt.linkedAccountId);
        }
    } finally {
        _syncing = false;
    }
}

export function syncDeleteBill(billId, data) {
    if (_syncing) return;
    const bill = (data.bills || []).find(b => b.id === billId);
    if (bill && bill.linkedDebtId) {
        bill.linkedDebtId = null;
    }
}

// ─── Migration ────────────────────────────────────

export function migrateEntityLinks(data) {
    if (!data.accounts) data.accounts = [];
    if (!data.debts) data.debts = [];
    if (!data.bills) data.bills = [];
    let changed = false;

    const normalize = (name) => (name || '').toLowerCase().trim()
        .replace(/\s+payment$/i, '')
        .replace(/\s+card$/i, '')
        .replace(/\s+account$/i, '');

    // 1. Link credit-card debts ↔ credit accounts by name
    data.debts.filter(d => d.type === 'credit-card' && !d.linkedAccountId).forEach(debt => {
        const match = data.accounts.find(a =>
            a.type === 'credit' && !a.linkedDebtId &&
            normalize(a.name) === normalize(debt.name)
        );
        if (match) {
            debt.linkedAccountId = match.id;
            match.linkedDebtId = debt.id;
            match.balance = debt.currentBalance;
            match.lastUpdated = new Date().toISOString();
            changed = true;
        }
    });

    // 2. Link mortgage debts ↔ property accounts by name
    data.debts.filter(d => d.type === 'mortgage' && !d.linkedAccountId).forEach(debt => {
        const match = data.accounts.find(a =>
            a.type === 'property' && !a.linkedDebtId &&
            (normalize(a.name) === normalize(debt.name) ||
             normalize(debt.name).includes(normalize(a.name)))
        );
        if (match) {
            debt.linkedAccountId = match.id;
            match.linkedDebtId = debt.id;
            match.amountOwed = debt.currentBalance;
            changed = true;
        }
    });

    // 2b. Link auto-loan debts ↔ vehicle accounts by name
    data.debts.filter(d => d.type === 'auto-loan' && !d.linkedAccountId).forEach(debt => {
        const match = data.accounts.find(a =>
            a.type === 'vehicle' && !a.linkedDebtId &&
            (normalize(a.name) === normalize(debt.name) ||
             normalize(debt.name).includes(normalize(a.name)))
        );
        if (match) {
            debt.linkedAccountId = match.id;
            match.linkedDebtId = debt.id;
            match.amountOwed = debt.currentBalance;
            changed = true;
        }
    });

    // 3. Link credit card bills ↔ debts by name / mask
    data.debts.filter(d => d.type === 'credit-card' && !findBillByLinkedDebtId(d.id, data.bills)).forEach(debt => {
        const match = findExistingBillForDebt(debt, data);
        if (match && isCreditCardBillCategory(match.category)) {
            match.linkedDebtId = debt.id;
            match.amount = debt.minimumPayment || match.amount;
            changed = true;
        }
    });

    // 4. Create missing credit accounts for unlinked credit-card debts
    data.debts.filter(d => d.type === 'credit-card' && !d.linkedAccountId).forEach(debt => {
        const account = {
            id: crypto.randomUUID(),
            name: debt.name,
            type: 'credit',
            balance: debt.currentBalance,
            linkedDebtId: debt.id,
            lastUpdated: new Date().toISOString()
        };
        data.accounts.push(account);
        debt.linkedAccountId = account.id;
        changed = true;
    });

    // 5. Create (or adopt) missing bills for debts with minimum payments
    data.debts.filter(d => d.minimumPayment > 0 && !findBillByLinkedDebtId(d.id, data.bills)).forEach(debt => {
        const existing = findExistingBillForDebt(debt, data);
        if (existing) {
            existing.linkedDebtId = debt.id;
            existing.amount = debt.minimumPayment;
        } else {
            data.bills.push(buildBillForDebt(debt, data));
        }
        changed = true;
    });

    return changed;
}
