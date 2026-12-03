import { StorageAdapter } from './services/storage-adapter.js';
import { migrateKeyNames, migrateBalanceHistory, migrateCategoryKeys, migrateBillCategoriesToUnifiedSet } from './services/migration-manager.js';
import { migrateEntityLinks, syncFromAccount, syncFromDebt, syncFromBill, syncDeleteAccount, syncDeleteDebt, syncDeleteBill } from './services/entity-linker.js';
import { generatePayDates, createBalanceSnapshot, createFinancialSnapshot, expandBillOccurrences, matchBillToPlaidTransactions, computeAutoTickUpdates, monthlyBillSpend, spendingExpenses } from './services/financial-service.js';
import { applyRulesToExpense, validateRule } from './services/transaction-rules.js';
import { dependentPaySchedule, resolvePaySchedule } from './services/pay-schedule-service.js';
import { EXPENSE_CATEGORIES as _builtinExpenseCategories, normalizeCategoryKey, getAllExpenseCategories } from './expense-categories.js';
import { validateBudget, computeBudgetStatus, computeAllBudgetStatuses, computeBudgetTotals, monthKey } from './services/budget-service.js';

const defaultData = {
    userName: 'User',
    dependentName: 'Partner',
    dependentEnabled: false,
    income: {
        user: {
            payAmount: 0,
            frequency: 'biweekly',
            nextPayDates: []
        },
        dependent: {
            payAmount: 0,            // per paycheck at `frequency` (monthly ⇒ per month)
            frequency: 'monthly',    // weekly | biweekly | semimonthly | monthly
            payStartDate: null,      // 'YYYY-MM-DD' anchor; null ⇒ no partner pay dates
            employed: false
        },
        combineDependentIncome: true
    },
    bills: [],
    dependentBills: [],
    paymentSources: [
        'Checking Account',
        'Credit Card'
    ],
    paySchedule: {
        startDate: new Date().toISOString().slice(0, 10), // Today as default anchor
        frequency: 'biweekly'    // biweekly, weekly, semimonthly, monthly
    },
    paidHistory: {}, // { "2026-01": { "bill-id": true } }
    accounts: [], // { id, name, type, balance, amountOwed?, lastUpdated } — type: checking|savings|credit|investment|retirement|property|vehicle|equipment|other-asset
    taxDocuments: [], // { id, taxYear, filename, mimeType, size, category, notes, uploadDate, owner: 'user'|'dependent' }
    taxYears: [], // explicitly created years (numbers)
    creditScores: {
        user: { score: null, lastUpdated: null },
        dependent: { score: null, lastUpdated: null }
    },
    debts: [], // { id, name, type, currentBalance, originalBalance, interestRate, minimumPayment, createdDate, notes }
    debtBudget: { totalMonthlyBudget: 0, strategy: 'avalanche' },
    debtStrategy: {
        // Debt Repayment Strategy planner (js/pages/debt-strategy.js).
        monthlyPayment: null,      // null → default to the sum of included minimums
        rateScenario: 'current',   // 'current' | '8' | '15' | '0' (uniform preview rate)
        includeTypes: null,        // null → default to credit cards (first-run); else array of debt types
        lumps: [],                 // { id, m: monthOffset, amt, label }
        perDebt: {},               // { [debtId]: { included?, joint?, refundableAmount? } }
        notes: [],                 // { id, title, body } — editable plan notes
    },
    expenses: [], // { id, name, amount, category, date, vendor, notes, createdDate, expenseType: 'personal'|'business', businessName?, plaidTransactionId?, source: 'manual'|'plaid', tags?: string[], ignored?: boolean, splitOf?: string|null, splitChildren?: string[] }
    transactionRules: [], // { id, name, enabled, priority, match: {field, op, value}, actions: {category?, addTags?, rename?, ignore?} } — see js/services/transaction-rules.js
    categoryBudgets: [], // { id, category, monthlyAmount, rollover, startMonth: 'YYYY-MM', notes? } — see js/services/budget-service.js
    taxDeductions: [], // { id, taxYear, category, description, amount, date, vendor, receiptDocId, notes }
    otherIncome: [], // { id, name, amount, frequency, category, notes } — category: rental|dividend|freelance|side-hustle|gift|other
    savingsGoals: [], // { id, name, targetAmount, currentAmount, targetDate, category, linkedAccountId, notes, createdDate }
    invites: [], // { id, email, type: 'partner'|'financial-planner'|'cpa', status: 'pending'|'accepted'|'declined', permissions: 'view'|'edit', invitedAt, acceptedAt?, inviteeUid? }
    sharedWith: [], // { uid, email, type, permissions, sharedAt } — people who have access to this account
    customCategories: [], // { id, name, color, createdAt } — user-defined bill categories
    customExpenseCategories: [], // { id, key, name, color, createdAt } — user-defined expense/budget categories
    vehicleMileage: [], // { id, vehicleAccountId, mileage, date, notes }
    vehicleTrips: [], // { id, vehicleAccountId, startMileage, endMileage, distance, date, purpose, notes }
    balanceHistory: [], // { date: "2026-01-15", checking, savings, investment, netWorth }
    notificationPreferences: {
        enabled: false,
        reminderDays: 1,
        preferredTime: '09:00',
        includeAutoPay: false
    },
    healthScoreSettings: {
        // conservative (50%) | balanced (75%) | aggressive (100%)
        // Controls how much credit taxable brokerage balances get toward
        // Liquid Reserves & Savings Cushion. See resolveInvestmentHaircut().
        riskTolerance: 'balanced'
    },
    dashboardLayout: null, // { order: [...widgetIds], hidden: [...widgetIds] }
    usageType: null, // 'personal' | 'business' | 'both' — set during onboarding
    businessNames: [], // ['Acme Corp', 'Side Hustle LLC'] — user-defined business names
    lastTransactionSync: null, // ISO date string of last Plaid transaction import
    dismissedRecurringSuggestions: [], // merchant keys user has dismissed
    setupComplete: false // set to true after first-run welcome screen
};

/**
 * Return a shallow-cloned rule whose actions.category is normalized to a
 * canonical EXPENSE_CATEGORIES key. Safe to call with partial updates.
 */
function normalizeRuleCategory(rule, storeLike) {
    if (!rule) return rule;
    if (!rule.actions || !rule.actions.category) return rule;
    const canonical = normalizeCategoryKey(rule.actions.category, storeLike);
    if (canonical === rule.actions.category) return rule;
    return { ...rule, actions: { ...rule.actions, category: canonical } };
}

class Store {
    constructor() {
        this._data = null;
        this._listeners = [];
        this._storage = new StorageAdapter();
    }

    // ─── Configuration (delegates to StorageAdapter) ──────────

    setMode(mode) { this._storage.setMode(mode); }
    initFirestore(uid) { this._storage.initFirestore(uid); }
    setAuthProvider(fn) { this._storage.setAuthProvider(fn); }
    startImpersonation(targetUid) { this._storage.startImpersonation(targetUid); }
    stopImpersonation() { this._storage.stopImpersonation(); }
    isImpersonating() { return this._storage.isImpersonating(); }
    getImpersonatedUid() { return this._storage.getImpersonatedUid(); }

    // ─── Initialization ──────────────────────────────────────

    async initFromServer() {
        this._data = await this._storage.load();

        if (!this._data) {
            this._data = JSON.parse(JSON.stringify(defaultData));
        }
        // Backfill any top-level schema keys the stored blob is missing so
        // readers can assume the shape (e.g. isBillPaid reads paidHistory).
        // Partial/imported/older data would otherwise crash on first render.
        this._backfillDefaults();

        // Run migrations
        const keysMigrated = migrateKeyNames(this._data);
        if (keysMigrated) this._syncToServer();

        // If data was loaded/migrated and has bills, mark setup as complete
        if (this._data.bills && this._data.bills.length > 0 && !this._data.setupComplete) {
            this._data.setupComplete = true;
            this._syncToServer();
        }

        // Migrate entity links (accounts ↔ debts ↔ bills)
        const linksMigrated = migrateEntityLinks(this._data);
        if (linksMigrated) this._syncToServer();

        // Normalize category keys across expenses/bills/rules/budgets so the
        // budget matcher lines up with Plaid imports + user-typed rule values.
        // Idempotent: re-running rewrites nothing once keys are canonical.
        const categoriesMigrated = migrateCategoryKeys(
            this._data,
            (value) => normalizeCategoryKey(value, this),
        );
        if (categoriesMigrated) this._syncToServer();

        // One-shot: unify the legacy bill category taxonomy into the expense
        // category set (bills/budgets/rules share one list). Labels with no
        // matching expense category become custom expense categories so
        // nothing is lost — e.g. a bill categorized "Insurance" makes
        // 'insurance' available to Budgets and Rules.
        const unified = migrateBillCategoriesToUnifiedSet(this._data, (label) => {
            const key = normalizeCategoryKey(label, this);
            return key && getAllExpenseCategories(this)[key] ? key : null;
        });
        if (unified) this._syncToServer();

        return this._data;
    }

    async reloadFromServer() {
        if (this._storage.isCloud()) {
            this._data = await this._storage.load({ forceServer: true });
        } else {
            this._data = await this._storage.load();
        }
        if (!this._data) {
            this._data = JSON.parse(JSON.stringify(defaultData));
        }
        this._backfillDefaults();
    }

    // Ensure every top-level key from the default schema exists on the loaded
    // data. Only fills genuinely-missing keys (undefined) — never overwrites
    // stored values, including intentional nulls like dashboardLayout.
    _backfillDefaults() {
        if (!this._data || typeof this._data !== 'object') return;
        for (const key of Object.keys(defaultData)) {
            if (this._data[key] === undefined) {
                this._data[key] = JSON.parse(JSON.stringify(defaultData[key]));
            }
        }
    }

    _load() {
        if (this._data) return this._data;
        this._data = JSON.parse(JSON.stringify(defaultData));
        return this._data;
    }

    // ─── Persistence ─────────────────────────────────────────

    _save() {
        this._notify();
        this._syncToServer();
    }

    _syncToServer() {
        this._storage.scheduleSave(this._data);
    }

    async forceSyncNow() {
        return this._storage.forceSave(this._data);
    }

    _notify() {
        this._listeners.forEach(fn => fn(this._data));
    }

    onChange(fn) {
        this._listeners.push(fn);
        return () => {
            this._listeners = this._listeners.filter(f => f !== fn);
        };
    }

    // ─── Generic Accessors ───────────────────────────────────

    getData() { return this._load(); }

    getUserName() {
        return this._load().userName || 'User';
    }

    setUserName(name) {
        this._load().userName = name;
        this._save();
    }

    getDependentName() {
        return this._load().dependentName || 'Partner';
    }

    setDependentName(name) {
        this._load().dependentName = name;
        this._save();
    }

    isDependentEnabled() {
        return this._load().dependentEnabled !== false;
    }

    setDependentEnabled(enabled) {
        this._load().dependentEnabled = enabled;
        this._save();
    }

    isSeeded() {
        return this._load().bills.length > 0;
    }

    isSetupComplete() {
        return this._load().setupComplete === true;
    }

    completeSetup() {
        this._load().setupComplete = true;
        this._save();
    }

    // ─── Custom Expense Categories (budget/expense taxonomy) ──

    getCustomExpenseCategories() {
        const data = this._load();
        if (!data.customExpenseCategories) data.customExpenseCategories = [];
        return data.customExpenseCategories;
    }

    addCustomExpenseCategory({ name, color }) {
        if (!name || typeof name !== 'string' || !name.trim()) throw new Error('Category name is required');
        const key = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (!key) throw new Error('Invalid category name');
        const data = this._load();
        if (!data.customExpenseCategories) data.customExpenseCategories = [];

        // Check built-ins too (imported at top of file)
        if (_builtinExpenseCategories[key]) throw new Error(`"${name}" already exists as a built-in category`);
        if (data.customExpenseCategories.some(c => c.key === key)) throw new Error(`"${name}" already exists`);

        const entry = {
            id: crypto.randomUUID(),
            key,
            name: name.trim(),
            color: color || '#94a3b8',
            createdAt: new Date().toISOString(),
        };
        data.customExpenseCategories.push(entry);
        this._save();
        return entry;
    }

    deleteCustomExpenseCategory(id) {
        const data = this._load();
        if (!data.customExpenseCategories) return;
        data.customExpenseCategories = data.customExpenseCategories.filter(c => c.id !== id);
        this._save();
    }

    // ─── Custom Categories CRUD (bill taxonomy) ─────────────

    getCustomCategories() {
        const data = this._load();
        if (!data.customCategories) data.customCategories = [];
        return data.customCategories;
    }

    addCustomCategory(category) {
        const data = this._load();
        if (!data.customCategories) data.customCategories = [];
        const exists = data.customCategories.find(c =>
            c.name.toLowerCase() === category.name.toLowerCase()
        );
        if (exists) throw new Error('A category with this name already exists');
        category.id = crypto.randomUUID();
        category.createdAt = new Date().toISOString();
        data.customCategories.push(category);
        this._save();
        return category;
    }

    updateCustomCategory(id, updates) {
        const data = this._load();
        if (!data.customCategories) return;
        const idx = data.customCategories.findIndex(c => c.id === id);
        if (idx !== -1) {
            if (updates.name && updates.name.toLowerCase() !== data.customCategories[idx].name.toLowerCase()) {
                const exists = data.customCategories.find(c =>
                    c.id !== id && c.name.toLowerCase() === updates.name.toLowerCase()
                );
                if (exists) throw new Error('A category with this name already exists');
            }
            data.customCategories[idx] = { ...data.customCategories[idx], ...updates };
            this._save();
        }
    }

    deleteCustomCategory(id) {
        const data = this._load();
        if (!data.customCategories) return;
        data.customCategories = data.customCategories.filter(c => c.id !== id);
        this._save();
    }

    // ─── Bills CRUD ──────────────────────────────────────────

    getBills() {
        return this._load().bills;
    }

    addBill(bill) {
        const data = this._load();
        bill.id = crypto.randomUUID();
        // Lets the overdue carry-forward logic skip bills that didn't exist
        // yet in the month being checked (bills without it are treated as old).
        if (!bill.createdAt) bill.createdAt = new Date().toISOString();
        // Coerce expenseCategory to its canonical key so budget matching works
        // regardless of whether the caller passed "Mortgage", "mortgage", or a
        // custom slug. Unknown strings pass through unchanged.
        if (bill.expenseCategory) {
            bill.expenseCategory = normalizeCategoryKey(bill.expenseCategory, this);
        }
        data.bills.push(bill);
        this._save();
        return bill;
    }

    updateBill(id, updates) {
        const data = this._load();
        const idx = data.bills.findIndex(b => b.id === id);
        if (idx !== -1) {
            if (updates && 'expenseCategory' in updates && updates.expenseCategory) {
                updates = { ...updates, expenseCategory: normalizeCategoryKey(updates.expenseCategory, this) };
            }
            data.bills[idx] = { ...data.bills[idx], ...updates };
            this._save();
            syncFromBill(data.bills[idx], data, () => this._save());
        }
    }

    deleteBill(id) {
        syncDeleteBill(id, this._data);
        const data = this._load();
        data.bills = data.bills.filter(b => b.id !== id);
        this._save();
    }

    // Paid status by month
    getPaidKey(year, month) {
        return `${year}-${String(month + 1).padStart(2, '0')}`;
    }

    isBillPaid(billId, year, month, occurrenceKey) {
        const data = this._load();
        const key = this.getPaidKey(year, month);
        if (!data.paidHistory[key]) return false;
        // If an occurrence key is provided, check that specific occurrence
        if (occurrenceKey) return !!data.paidHistory[key][occurrenceKey];
        // Check old-style billId key (monthly/yearly/semi-annual bills, or legacy data)
        if (data.paidHistory[key][billId]) return true;
        // For recurring bills checked without occurrence key (e.g. dashboard summary),
        // check if ANY occurrence of this bill is marked paid
        const prefix = billId + '_';
        return Object.keys(data.paidHistory[key]).some(k => k.startsWith(prefix) && data.paidHistory[key][k]);
    }

    toggleBillPaid(billId, year, month, occurrenceKey) {
        const data = this._load();
        const key = this.getPaidKey(year, month);
        if (!data.paidHistory[key]) data.paidHistory[key] = {};
        const paidKey = occurrenceKey || billId;
        data.paidHistory[key][paidKey] = !data.paidHistory[key][paidKey];
        this._save();
        return data.paidHistory[key][paidKey];
    }

    // Idempotent set (vs. toggle) — used by the overdue bulk-dismiss and the
    // auto-tick reconciler, where "already paid" must stay paid.
    setBillPaid(billId, year, month, paid = true, occurrenceKey) {
        const data = this._load();
        const key = this.getPaidKey(year, month);
        if (!data.paidHistory[key]) data.paidHistory[key] = {};
        data.paidHistory[key][occurrenceKey || billId] = !!paid;
        this._save();
    }

    // ─── Auto-pay reconciliation ─────────────────────────────
    //
    // Off by default: manual ticking is the reconciliation workflow (you
    // confirm against real bank activity). When enabled, monthly auto-pay
    // bills are marked paid automatically once their due date passes.

    getAutoTickAutoPay() {
        return this._load().autoTickAutoPay === true;
    }

    setAutoTickAutoPay(enabled) {
        this._load().autoTickAutoPay = !!enabled;
        this._save();
    }

    // Apply any pending auto-ticks (previous + current month). Cheap and
    // idempotent — safe to call on every dashboard/bills render. Returns the
    // number of marks written.
    reconcileAutoPayBills(now = new Date()) {
        if (!this.getAutoTickAutoPay()) return 0;
        const updates = computeAutoTickUpdates(
            this.getBills(),
            (id, y, m) => this.isBillPaid(id, y, m),
            now,
        );
        updates.forEach(u => this.setBillPaid(u.id, u.year, u.month, true));
        return updates.length;
    }

    /**
     * Calculate bill payment rate over the last N months (0-1).
     *
     * A bill counts as paid in a given month if EITHER:
     *   (a) it is marked paid manually in `paidHistory`, OR
     *   (b) a Plaid-synced expense exists around the bill's due date
     *       with a matching amount (±5% or ±$1).
     *
     * This fixes the "I paid on autopay but forgot to tick the box" issue
     * that was artificially tanking users' payment score.
     *
     * Returns null if there is insufficient data to score (no bills at all).
     */
    getBillPaymentRate(months = 3) {
        const data = this._load();
        const bills = (data.bills || []).filter(b => !b.frozen && !b.excludeFromTotal);
        if (bills.length === 0) return null;

        const expenses = data.expenses || [];
        const now = new Date();
        let totalBills = 0;
        let paidBills = 0;

        for (let i = 0; i < months; i++) {
            let y = now.getFullYear();
            let m = now.getMonth() - i;
            while (m < 0) { m += 12; y--; }

            const key = this.getPaidKey(y, m);
            const monthHistory = data.paidHistory[key] || {};

            for (const bill of bills) {
                // Skip yearly/semi-annual/every-2-months bills not due this month
                if (bill.frequency === 'yearly' && bill.dueMonth !== m) continue;
                if (bill.frequency === 'semi-annual') {
                    const secondMonth = (bill.dueMonth + 6) % 12;
                    if (bill.dueMonth !== m && secondMonth !== m) continue;
                }
                if (bill.frequency === 'every-2-months' &&
                    ((m - (bill.dueMonth != null ? bill.dueMonth : 0)) % 2 + 2) % 2 !== 0) continue;
                totalBills++;

                // (a) Manually marked paid — either by billId or any occurrence key
                if (monthHistory[bill.id]) {
                    paidBills++;
                    continue;
                }
                const prefix = bill.id + '_';
                if (Object.keys(monthHistory).some(k => k.startsWith(prefix) && monthHistory[k])) {
                    paidBills++;
                    continue;
                }

                // (b) Plaid fallback — scan for a matching transaction near the
                // expected due date. Covers users who pay on autopay but haven't
                // ticked the paid checkbox in the app.
                const dueDay = bill.dueDay || 1;
                let dueDate;
                if (bill.frequency === 'semi-annual') {
                    // Semi-annual: use whichever of the two cycle months equals
                    // the loop month.
                    dueDate = new Date(y, m, dueDay);
                } else {
                    dueDate = new Date(y, m, dueDay);
                }
                const { matched } = matchBillToPlaidTransactions(bill, dueDate, expenses);
                if (matched) paidBills++;
            }
        }

        return totalBills > 0 ? paidBills / totalBills : null;
    }

    // ─── Dependent Bills CRUD ────────────────────────────────

    getDependentBills() {
        return this._load().dependentBills || [];
    }

    addDependentBill(bill) {
        const data = this._load();
        if (!data.dependentBills) data.dependentBills = [];
        bill.id = crypto.randomUUID();
        data.dependentBills.push(bill);
        this._save();
        return bill;
    }

    updateDependentBill(id, updates) {
        const data = this._load();
        if (!data.dependentBills) return;
        const idx = data.dependentBills.findIndex(b => b.id === id);
        if (idx !== -1) {
            data.dependentBills[idx] = { ...data.dependentBills[idx], ...updates };
            this._save();
        }
    }

    deleteDependentBill(id) {
        const data = this._load();
        if (!data.dependentBills) return;
        data.dependentBills = data.dependentBills.filter(b => b.id !== id);
        this._save();
    }

    toggleDependentCovering(id) {
        const data = this._load();
        if (!data.dependentBills) return false;
        const bill = data.dependentBills.find(b => b.id === id);
        if (bill) {
            bill.userCovering = !bill.userCovering;
            this._save();
            return bill.userCovering;
        }
        return false;
    }

    // ─── Income ──────────────────────────────────────────────

    getIncome() {
        return this._load().income;
    }

    updateIncome(who, updates) {
        const data = this._load();
        if (who) {
            data.income[who] = { ...data.income[who], ...updates };
        } else {
            Object.assign(data.income, updates);
        }
        this._save();
    }

    // ─── Payment Sources ─────────────────────────────────────

    getPaymentSources() {
        return this._load().paymentSources;
    }

    addPaymentSource(name) {
        const data = this._load();
        if (!data.paymentSources.includes(name)) {
            data.paymentSources.push(name);
            this._save();
        }
    }

    renamePaymentSource(oldName, newName) {
        const data = this._load();
        const idx = data.paymentSources.indexOf(oldName);
        if (idx === -1 || !newName) return;
        data.paymentSources[idx] = newName;
        (data.bills || []).forEach(b => {
            if (b.paymentSource === oldName) b.paymentSource = newName;
        });
        (data.dependentBills || []).forEach(b => {
            if (b.paymentSource === oldName) b.paymentSource = newName;
        });
        this._save();
    }

    removePaymentSource(name) {
        const data = this._load();
        data.paymentSources = data.paymentSources.filter(s => s !== name);
        this._save();
    }

    // ─── Pay Schedule ────────────────────────────────────────

    getPaySchedule() {
        const data = this._load();
        if (!data.paySchedule) {
            data.paySchedule = { startDate: '2026-01-02', frequency: 'biweekly' };
        }
        return data.paySchedule;
    }

    updatePaySchedule(updates) {
        const data = this._load();
        if (!data.paySchedule) {
            data.paySchedule = { startDate: '2026-01-02', frequency: 'biweekly' };
        }
        data.paySchedule = { ...data.paySchedule, ...updates };
        this._save();
    }

    getPayDates(rangeStartStr, rangeEndStr) {
        return generatePayDates(this.getPaySchedule(), rangeStartStr, rangeEndStr);
    }

    getPayDateStrings(rangeStart, rangeEnd) {
        return this.getPayDates(rangeStart, rangeEnd).map(d => d.toISOString().slice(0, 10));
    }

    // ─── Partner Pay Schedule ────────────────────────────────
    //
    // The partner's schedule lives on income.dependent (frequency +
    // payStartDate) rather than in a second top-level paySchedule, so it stays
    // with the rest of their income record. Without an anchor date there are
    // no partner pay dates and callers fall back to the user's schedule.

    /** { startDate, frequency } for the partner, or null if no anchor date is set. */
    getDependentPaySchedule() {
        return dependentPaySchedule(this.getIncome());
    }

    hasDependentPaySchedule() {
        return this.getDependentPaySchedule() !== null;
    }

    getDependentPayDates(rangeStartStr, rangeEndStr) {
        const schedule = this.getDependentPaySchedule();
        return schedule ? generatePayDates(schedule, rangeStartStr, rangeEndStr) : [];
    }

    /**
     * Pay dates for a Bills owner filter: the partner's own schedule when
     * viewing their bills and one is set, otherwise the user's.
     * Returns { dates, owner, fallback } — see resolvePaySchedule().
     */
    getPayDatesFor(ownerFilter, rangeStartStr, rangeEndStr) {
        const resolved = resolvePaySchedule(ownerFilter, this.getPaySchedule(), this.getIncome(), this.isDependentEnabled());
        return { ...resolved, dates: generatePayDates(resolved.schedule, rangeStartStr, rangeEndStr) };
    }

    // ─── Credit Scores ───────────────────────────────────────

    getCreditScores() {
        const data = this._load();
        if (!data.creditScores) data.creditScores = {};
        if (!data.creditScores.user) data.creditScores.user = { score: null, lastUpdated: null };
        if (!data.creditScores.dependent) data.creditScores.dependent = { score: null, lastUpdated: null };
        return data.creditScores;
    }

    updateCreditScore(who, score) {
        const data = this._load();
        if (!data.creditScores) data.creditScores = {};
        if (!data.creditScores.user) data.creditScores.user = { score: null, lastUpdated: null };
        if (!data.creditScores.dependent) data.creditScores.dependent = { score: null, lastUpdated: null };
        data.creditScores[who] = { score, lastUpdated: new Date().toISOString() };
        this._save();
    }

    // ─── Accounts ────────────────────────────────────────────

    getAccounts() {
        const data = this._load();
        if (!data.accounts) data.accounts = [];
        return data.accounts;
    }

    addAccount(account) {
        const data = this._load();
        if (!data.accounts) data.accounts = [];
        account.id = crypto.randomUUID();
        account.lastUpdated = new Date().toISOString();
        data.accounts.push(account);
        this._save();
        syncFromAccount(account, data, () => this._save());
        return account;
    }

    updateAccount(id, updates) {
        const data = this._load();
        if (!data.accounts) return;
        const idx = data.accounts.findIndex(a => a.id === id);
        if (idx !== -1) {
            data.accounts[idx] = { ...data.accounts[idx], ...updates, lastUpdated: new Date().toISOString() };
            this._save();
            syncFromAccount(data.accounts[idx], data, () => this._save());
        }
    }

    deleteAccount(id) {
        syncDeleteAccount(id, this._data);
        const data = this._load();
        if (!data.accounts) return;
        data.accounts = data.accounts.filter(a => a.id !== id);
        this._save();
    }

    // ─── Holding Overrides ─────────────────────────────────────
    // Per-account, per-security manual adjustments that survive Plaid refreshes.
    // Use case: Plaid sometimes reports an RSU grant's full granted quantity
    // even though only a portion is currently held (vested - sold). The override
    // lets the user pin the real number or exclude the holding entirely.
    // Shape: account.holdingOverrides = { [securityId]: { quantity, excluded, note, updatedAt } }

    setHoldingOverride(accountId, securityId, override) {
        if (!accountId || !securityId) return;
        const data = this._load();
        if (!data.accounts) return;
        const acct = data.accounts.find(a => a.id === accountId);
        if (!acct) return;
        if (!acct.holdingOverrides) acct.holdingOverrides = {};
        acct.holdingOverrides[securityId] = {
            ...(acct.holdingOverrides[securityId] || {}),
            ...override,
            updatedAt: new Date().toISOString(),
        };
        acct.lastUpdated = new Date().toISOString();
        this._save();
    }

    clearHoldingOverride(accountId, securityId) {
        if (!accountId || !securityId) return;
        const data = this._load();
        if (!data.accounts) return;
        const acct = data.accounts.find(a => a.id === accountId);
        if (!acct || !acct.holdingOverrides) return;
        delete acct.holdingOverrides[securityId];
        if (Object.keys(acct.holdingOverrides).length === 0) {
            delete acct.holdingOverrides;
        }
        acct.lastUpdated = new Date().toISOString();
        this._save();
    }

    // ─── Vehicle Mileage ─────────────────────────────────────

    getVehicleMileage(vehicleAccountId) {
        const data = this._load();
        if (!data.vehicleMileage) data.vehicleMileage = [];
        return data.vehicleMileage
            .filter(m => m.vehicleAccountId === vehicleAccountId)
            .sort((a, b) => new Date(b.date) - new Date(a.date));
    }

    addVehicleMileage(entry) {
        const data = this._load();
        if (!data.vehicleMileage) data.vehicleMileage = [];
        entry.id = crypto.randomUUID();
        data.vehicleMileage.push(entry);
        this._save();
        return entry;
    }

    updateVehicleMileage(id, updates) {
        const data = this._load();
        if (!data.vehicleMileage) return;
        const idx = data.vehicleMileage.findIndex(m => m.id === id);
        if (idx !== -1) {
            data.vehicleMileage[idx] = { ...data.vehicleMileage[idx], ...updates };
            this._save();
        }
    }

    deleteVehicleMileage(id) {
        const data = this._load();
        if (!data.vehicleMileage) return;
        data.vehicleMileage = data.vehicleMileage.filter(m => m.id !== id);
        this._save();
    }

    // ─── Vehicle Trips ───────────────────────────────────────

    getVehicleTrips(vehicleAccountId) {
        const data = this._load();
        if (!data.vehicleTrips) data.vehicleTrips = [];
        return data.vehicleTrips
            .filter(t => t.vehicleAccountId === vehicleAccountId)
            .sort((a, b) => new Date(b.date) - new Date(a.date));
    }

    addVehicleTrip(trip) {
        const data = this._load();
        if (!data.vehicleTrips) data.vehicleTrips = [];
        trip.id = crypto.randomUUID();
        trip.distance = (trip.endMileage || 0) - (trip.startMileage || 0);
        data.vehicleTrips.push(trip);
        this._save();
        return trip;
    }

    updateVehicleTrip(id, updates) {
        const data = this._load();
        if (!data.vehicleTrips) return;
        const idx = data.vehicleTrips.findIndex(t => t.id === id);
        if (idx !== -1) {
            data.vehicleTrips[idx] = { ...data.vehicleTrips[idx], ...updates };
            if (data.vehicleTrips[idx].endMileage && data.vehicleTrips[idx].startMileage) {
                data.vehicleTrips[idx].distance = data.vehicleTrips[idx].endMileage - data.vehicleTrips[idx].startMileage;
            }
            this._save();
        }
    }

    deleteVehicleTrip(id) {
        const data = this._load();
        if (!data.vehicleTrips) return;
        data.vehicleTrips = data.vehicleTrips.filter(t => t.id !== id);
        this._save();
    }

    // ─── Balance History ─────────────────────────────────────

    getBalanceHistory() {
        const data = this._load();
        if (!data.balanceHistory) data.balanceHistory = [];
        migrateBalanceHistory(data.balanceHistory);
        return data.balanceHistory.sort((a, b) => a.date.localeCompare(b.date));
    }

    snapshotBalances() {
        const data = this._load();
        if (!data.balanceHistory) data.balanceHistory = [];
        if (!data.accounts) data.accounts = [];

        migrateBalanceHistory(data.balanceHistory);

        const snapshot = createBalanceSnapshot(data.accounts, data.debts);

        const existingIdx = data.balanceHistory.findIndex(h => h.date === snapshot.date);
        if (existingIdx !== -1) {
            data.balanceHistory[existingIdx] = snapshot;
        } else {
            data.balanceHistory.push(snapshot);
        }

        // Keep only last 365 days
        data.balanceHistory.sort((a, b) => a.date.localeCompare(b.date));
        if (data.balanceHistory.length > 365) {
            data.balanceHistory = data.balanceHistory.slice(-365);
        }

        // Monthly cashflow snapshot (recurring bill commitment + income) for the
        // bills/spending trend. The current month's row updates on every load so
        // it reflects the latest bill total; past months stay frozen.
        if (!Array.isArray(data.financialHistory)) data.financialHistory = [];
        const fSnap = createFinancialSnapshot(data);
        const fIdx = data.financialHistory.findIndex(h => h.month === fSnap.month);
        if (fIdx !== -1) data.financialHistory[fIdx] = fSnap;
        else data.financialHistory.push(fSnap);
        data.financialHistory.sort((a, b) => a.month.localeCompare(b.month));
        if (data.financialHistory.length > 24) {
            data.financialHistory = data.financialHistory.slice(-24);
        }

        this._save();
        return snapshot;
    }

    getFinancialHistory() {
        const data = this._load();
        if (!Array.isArray(data.financialHistory)) data.financialHistory = [];
        return data.financialHistory;
    }

    // ─── Tax Documents ───────────────────────────────────────

    getTaxYears() {
        const data = this._load();
        if (!data.taxDocuments) data.taxDocuments = [];
        if (!data.taxYears) data.taxYears = [];
        const docYears = data.taxDocuments.map(d => d.taxYear);
        return [...new Set([...data.taxYears, ...docYears])].sort((a, b) => b - a);
    }

    addTaxYear(year) {
        const data = this._load();
        if (!data.taxYears) data.taxYears = [];
        if (!data.taxYears.includes(year)) {
            data.taxYears.push(year);
            data.taxYears.sort((a, b) => b - a);
            this._save();
        }
    }

    deleteTaxYear(year) {
        const data = this._load();
        if (!data.taxYears) return;
        data.taxYears = data.taxYears.filter(y => y !== year);
        this._save();
    }

    getTaxDocuments(taxYear) {
        const data = this._load();
        if (!data.taxDocuments) data.taxDocuments = [];
        if (taxYear !== undefined) return data.taxDocuments.filter(d => d.taxYear === taxYear);
        return data.taxDocuments;
    }

    addTaxDocument(doc) {
        const data = this._load();
        if (!data.taxDocuments) data.taxDocuments = [];
        doc.id = crypto.randomUUID();
        doc.uploadDate = new Date().toISOString();
        doc.owner = doc.owner || 'user';
        data.taxDocuments.push(doc);
        this._save();
        return doc;
    }

    updateTaxDocument(id, updates) {
        const data = this._load();
        if (!data.taxDocuments) return;
        const idx = data.taxDocuments.findIndex(d => d.id === id);
        if (idx !== -1) {
            data.taxDocuments[idx] = { ...data.taxDocuments[idx], ...updates };
            this._save();
        }
    }

    deleteTaxDocument(id) {
        const data = this._load();
        if (!data.taxDocuments) return;
        data.taxDocuments = data.taxDocuments.filter(d => d.id !== id);
        this._save();
    }

    // ─── Debts ───────────────────────────────────────────────

    getDebts() {
        const data = this._load();
        if (!data.debts) data.debts = [];
        return data.debts;
    }

    addDebt(debt) {
        const data = this._load();
        if (!data.debts) data.debts = [];
        debt.id = crypto.randomUUID();
        debt.createdDate = new Date().toISOString();
        data.debts.push(debt);
        this._save();
        syncFromDebt(debt, data, () => this._save());
        return debt;
    }

    updateDebt(id, updates) {
        const data = this._load();
        if (!data.debts) return;
        const idx = data.debts.findIndex(d => d.id === id);
        if (idx !== -1) {
            data.debts[idx] = { ...data.debts[idx], ...updates };
            this._save();
            syncFromDebt(data.debts[idx], data, () => this._save());
        }
    }

    deleteDebt(id) {
        syncDeleteDebt(id, this._data);
        const data = this._load();
        if (!data.debts) return;
        data.debts = data.debts.filter(d => d.id !== id);
        this._save();
    }

    getDebtBudget() {
        const data = this._load();
        if (!data.debtBudget) data.debtBudget = { totalMonthlyBudget: 0, strategy: 'avalanche' };
        return data.debtBudget;
    }

    updateDebtBudget(updates) {
        const data = this._load();
        if (!data.debtBudget) data.debtBudget = { totalMonthlyBudget: 0, strategy: 'avalanche' };
        data.debtBudget = { ...data.debtBudget, ...updates };
        this._save();
    }

    // ─── Tax Deductions ──────────────────────────────────────

    getTaxDeductions(taxYear) {
        const data = this._load();
        if (!data.taxDeductions) data.taxDeductions = [];
        if (taxYear !== undefined) return data.taxDeductions.filter(d => d.taxYear === taxYear);
        return data.taxDeductions;
    }

    addTaxDeduction(deduction) {
        const data = this._load();
        if (!data.taxDeductions) data.taxDeductions = [];
        deduction.id = crypto.randomUUID();
        deduction.createdDate = new Date().toISOString();
        data.taxDeductions.push(deduction);
        this._save();
        return deduction;
    }

    updateTaxDeduction(id, updates) {
        const data = this._load();
        if (!data.taxDeductions) return;
        const idx = data.taxDeductions.findIndex(d => d.id === id);
        if (idx !== -1) {
            data.taxDeductions[idx] = { ...data.taxDeductions[idx], ...updates };
            this._save();
        }
    }

    deleteTaxDeduction(id) {
        const data = this._load();
        if (!data.taxDeductions) return;
        data.taxDeductions = data.taxDeductions.filter(d => d.id !== id);
        this._save();
    }

    // ─── Other Income Sources ────────────────────────────────

    getOtherIncome() {
        const data = this._load();
        if (!data.otherIncome) data.otherIncome = [];
        let needsSave = false;
        data.otherIncome.forEach(item => {
            if (!item.id) {
                item.id = crypto.randomUUID();
                needsSave = true;
            }
        });
        if (needsSave) this._save();
        return data.otherIncome;
    }

    addOtherIncome(source) {
        const data = this._load();
        if (!data.otherIncome) data.otherIncome = [];
        source.id = crypto.randomUUID();
        data.otherIncome.push(source);
        this._save();
        return source;
    }

    updateOtherIncome(id, updates) {
        const data = this._load();
        if (!data.otherIncome) return;
        const idx = data.otherIncome.findIndex(s => s.id === id);
        if (idx !== -1) {
            data.otherIncome[idx] = { ...data.otherIncome[idx], ...updates };
            this._save();
        }
    }

    deleteOtherIncome(id) {
        const data = this._load();
        if (!data.otherIncome) return;
        data.otherIncome = data.otherIncome.filter(s => s.id !== id);
        this._save();
    }

    // ─── Expenses ────────────────────────────────────────────

    getExpenses() {
        const data = this._load();
        if (!data.expenses) data.expenses = [];
        let needsSave = false;
        data.expenses.forEach(item => {
            if (!item.id) {
                item.id = crypto.randomUUID();
                needsSave = true;
            }
        });
        if (needsSave) this._save();
        return data.expenses;
    }

    addExpense(expense) {
        const data = this._load();
        if (!data.expenses) data.expenses = [];
        expense.id = crypto.randomUUID();
        expense.createdDate = new Date().toISOString();
        // Normalize category so budget rollups and reports see canonical keys.
        if (expense.category) {
            expense.category = normalizeCategoryKey(expense.category, this);
        }
        data.expenses.push(expense);
        this._save();
        return expense;
    }

    updateExpense(id, updates) {
        const data = this._load();
        if (!data.expenses) return;
        const idx = data.expenses.findIndex(e => e.id === id);
        if (idx !== -1) {
            if (updates && 'category' in updates && updates.category) {
                updates = { ...updates, category: normalizeCategoryKey(updates.category, this) };
            }
            // updateExpense is only ever called from user-facing edit paths
            // (expense modal, inline category picker, business assignment).
            // If the user touched a field rules also set, mark the expense as
            // manually overridden so "Re-run on all expenses" leaves it alone.
            const RULE_FIELDS = ['category', 'name', 'tags', 'ignored', 'expenseType', 'businessName'];
            const touchesRuleField = updates && RULE_FIELDS.some(f => f in updates);
            data.expenses[idx] = {
                ...data.expenses[idx],
                ...updates,
                ...(touchesRuleField ? { manualOverride: true } : {}),
            };
            this._save();
        }
    }

    deleteExpense(id) {
        const data = this._load();
        if (!data.expenses) return;
        // Tell the storage adapter about deleted Plaid transactions so its
        // stale-tab merge doesn't resurrect them on the next save.
        const victim = data.expenses.find(e => e.id === id);
        if (victim && victim.plaidTransactionId) {
            this._storage.noteDeletedPlaidTransaction(victim.plaidTransactionId);
        }
        data.expenses = data.expenses.filter(e => e.id !== id);
        this._save();
    }

    // ─── Dismissed Recurring Suggestions ─────────────────────

    getDismissedRecurringSuggestions() {
        const data = this._load();
        if (!data.dismissedRecurringSuggestions) data.dismissedRecurringSuggestions = [];
        return data.dismissedRecurringSuggestions;
    }

    dismissRecurringSuggestion(merchantKey) {
        const data = this._load();
        if (!data.dismissedRecurringSuggestions) data.dismissedRecurringSuggestions = [];
        if (!data.dismissedRecurringSuggestions.includes(merchantKey)) {
            data.dismissedRecurringSuggestions.push(merchantKey);
            this._save();
        }
    }

    undismissRecurringSuggestion(merchantKey) {
        const data = this._load();
        if (!data.dismissedRecurringSuggestions) return;
        data.dismissedRecurringSuggestions = data.dismissedRecurringSuggestions.filter(k => k !== merchantKey);
        this._save();
    }

    // ─── Business Names ──────────────────────────────────────

    getBusinessNames() {
        const data = this._load();
        if (!data.businessNames) data.businessNames = [];
        return data.businessNames;
    }

    addBusinessName(name) {
        const data = this._load();
        if (!data.businessNames) data.businessNames = [];
        if (!data.businessNames.includes(name)) {
            data.businessNames.push(name);
            this._save();
        }
        return data.businessNames;
    }

    removeBusinessName(name) {
        const data = this._load();
        if (!data.businessNames) return;
        data.businessNames = data.businessNames.filter(n => n !== name);
        // Keep default in sync — if the default business was removed, clear it.
        if (data.defaultBusinessName === name) delete data.defaultBusinessName;
        this._save();
    }

    renameBusinessName(oldName, newName) {
        const data = this._load();
        if (!data.businessNames) return;
        const idx = data.businessNames.indexOf(oldName);
        if (idx !== -1) {
            data.businessNames[idx] = newName;
            if (data.expenses) {
                data.expenses.forEach(e => {
                    if (e.businessName === oldName) e.businessName = newName;
                });
            }
            // Preserve the default pointer across renames.
            if (data.defaultBusinessName === oldName) data.defaultBusinessName = newName;
            this._save();
        }
    }

    /**
     * The business name used by the inline Personal↔Business toggle on the
     * Expenses table. Only meaningful when the user has 2+ businesses;
     * otherwise the toggle falls back to the single business (or null).
     */
    getDefaultBusinessName() {
        return this._load().defaultBusinessName || null;
    }

    setDefaultBusinessName(name) {
        const data = this._load();
        if (name) {
            data.defaultBusinessName = name;
        } else {
            delete data.defaultBusinessName;
        }
        this._save();
    }

    // ─── Usage Type ──────────────────────────────────────────

    getUsageType() {
        return this._load().usageType || null;
    }

    setUsageType(type) {
        this._load().usageType = type;
        this._save();
    }

    // ─── Transaction Sync ────────────────────────────────────

    getLastTransactionSync() {
        return this._load().lastTransactionSync || null;
    }

    setLastTransactionSync(dateStr) {
        this._load().lastTransactionSync = dateStr;
        this._save();
    }

    importPlaidTransactions(transactions) {
        const data = this._load();
        if (!data.expenses) data.expenses = [];
        if (!data.transactionRules) data.transactionRules = [];
        let imported = 0;
        for (const txn of transactions) {
            if (data.expenses.some(e => e.plaidTransactionId === txn.plaidTransactionId)) continue;
            let expense = {
                id: crypto.randomUUID(),
                name: txn.name,
                amount: txn.amount,
                // Plaid returns labels like "Groceries"/"Food and Drink" — normalize
                // to the canonical EXPENSE_CATEGORIES key so downstream budget
                // rollups match by value, not by capitalization.
                category: normalizeCategoryKey(txn.category, this) || 'other',
                date: txn.date,
                vendor: txn.merchantName || '',
                notes: '',
                createdDate: new Date().toISOString(),
                expenseType: 'personal',
                businessName: null,
                plaidTransactionId: txn.plaidTransactionId,
                plaidAccountId: txn.plaidAccountId,
                plaidPfc: txn.plaidPfc || null,
                source: 'plaid',
                tags: [],
                ignored: false,
            };
            // Apply user-defined transaction rules (categorize, tag, rename, ignore)
            expense = applyRulesToExpense(data.transactionRules, expense);
            data.expenses.push(expense);
            imported++;
        }
        if (imported > 0) this._save();
        return imported;
    }

    // ─── Transaction Rules ───────────────────────────────────

    getRules() {
        const data = this._load();
        if (!data.transactionRules) data.transactionRules = [];
        return data.transactionRules;
    }

    addRule(rule) {
        const err = validateRule(rule);
        if (err) throw new Error(err);
        const data = this._load();
        if (!data.transactionRules) data.transactionRules = [];
        // The rules UI is a plain text input — users type "Mortgage" or
        // "Groceries" (display labels), which never match lowercase budget
        // keys. Coerce here so rules written today apply cleanly to every
        // downstream consumer (budgets, variance reports, Sankey).
        const normalizedRule = normalizeRuleCategory(rule, this);
        const next = {
            id: crypto.randomUUID(),
            enabled: true,
            priority: data.transactionRules.length, // append to end
            ...normalizedRule,
        };
        data.transactionRules.push(next);
        this._save();
        return next;
    }

    updateRule(id, updates) {
        const data = this._load();
        if (!data.transactionRules) return;
        const idx = data.transactionRules.findIndex(r => r.id === id);
        if (idx === -1) return;
        const normalizedUpdates = normalizeRuleCategory(updates, this);
        const merged = { ...data.transactionRules[idx], ...normalizedUpdates };
        const err = validateRule(merged);
        if (err) throw new Error(err);
        data.transactionRules[idx] = merged;
        this._save();
    }

    deleteRule(id) {
        const data = this._load();
        if (!data.transactionRules) return;
        data.transactionRules = data.transactionRules.filter(r => r.id !== id);
        this._save();
    }

    /**
     * Re-apply all rules to every existing expense. Useful after creating
     * or editing rules retroactively.
     * Returns the number of expenses whose JSON representation changed.
     */
    reapplyRulesToAllExpenses() {
        const data = this._load();
        if (!data.expenses || !data.transactionRules) return 0;
        let changed = 0;
        let skipped = 0;
        for (let i = 0; i < data.expenses.length; i++) {
            // Manual edits win: an expense the user has hand-edited is theirs.
            // Rules only reshape untouched (auto-categorized) expenses.
            if (data.expenses[i].manualOverride) { skipped++; continue; }
            const before = JSON.stringify(data.expenses[i]);
            const after = applyRulesToExpense(data.transactionRules, data.expenses[i]);
            if (JSON.stringify(after) !== before) {
                data.expenses[i] = after;
                changed++;
            }
        }
        if (changed > 0) this._save();
        return { changed, skipped };
    }

    // ─── Tags ────────────────────────────────────────────────

    getAllExpenseTags() {
        const data = this._load();
        const tags = new Set();
        (data.expenses || []).forEach(e => {
            (Array.isArray(e.tags) ? e.tags : []).forEach(t => {
                const clean = String(t).trim();
                if (clean) tags.add(clean);
            });
        });
        return [...tags].sort();
    }

    // ─── Splits ──────────────────────────────────────────────

    /**
     * Split an expense into N child parts. Each part has its own category,
     * tags, amount, and optional note. The parent expense is kept but marked
     * as split (via `splitChildren`) and excluded from reporting totals to
     * avoid double-counting (reports should sum children, skip parents with
     * a non-empty splitChildren array).
     *
     * @param {string} parentId
     * @param {Array<{amount, category, tags?, notes?}>} parts
     */
    splitExpense(parentId, parts) {
        if (!Array.isArray(parts) || parts.length < 2) {
            throw new Error('A split requires at least 2 parts');
        }
        const data = this._load();
        if (!data.expenses) data.expenses = [];
        const parent = data.expenses.find(e => e.id === parentId);
        if (!parent) throw new Error('Parent expense not found');
        if (Array.isArray(parent.splitChildren) && parent.splitChildren.length > 0) {
            throw new Error('Expense is already split — unsplit first before re-splitting');
        }

        const total = parts.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
        if (Math.abs(total - Number(parent.amount)) > 0.01) {
            throw new Error(`Split parts total ${total.toFixed(2)} does not match parent amount ${Number(parent.amount).toFixed(2)}`);
        }

        const childIds = [];
        for (const part of parts) {
            const child = {
                id: crypto.randomUUID(),
                name: parent.name,
                amount: Number(part.amount),
                category: part.category || parent.category || 'other',
                date: parent.date,
                vendor: parent.vendor || '',
                notes: part.notes || '',
                createdDate: new Date().toISOString(),
                expenseType: parent.expenseType || 'personal',
                businessName: parent.businessName || null,
                plaidTransactionId: null, // children are manual subdivisions, don't dedupe against Plaid
                plaidAccountId: parent.plaidAccountId || null,
                source: 'split',
                tags: Array.isArray(part.tags) ? [...part.tags] : [],
                ignored: false,
                splitOf: parent.id,
            };
            data.expenses.push(child);
            childIds.push(child.id);
        }

        parent.splitChildren = childIds;
        this._save();
        return childIds;
    }

    /**
     * Undo a split — deletes all children and restores the parent to
     * being counted again.
     */
    unsplitExpense(parentId) {
        const data = this._load();
        if (!data.expenses) return;
        const parent = data.expenses.find(e => e.id === parentId);
        if (!parent || !Array.isArray(parent.splitChildren) || parent.splitChildren.length === 0) return;
        const childIds = new Set(parent.splitChildren);
        data.expenses = data.expenses.filter(e => !childIds.has(e.id));
        parent.splitChildren = [];
        this._save();
    }

    // ─── Category Budgets ────────────────────────────────────

    getBudgets() {
        const data = this._load();
        if (!data.categoryBudgets) data.categoryBudgets = [];
        return data.categoryBudgets;
    }

    addBudget(budget) {
        const err = validateBudget(budget);
        if (err) throw new Error(err);
        const data = this._load();
        if (!data.categoryBudgets) data.categoryBudgets = [];
        // Normalize so the "one active budget per target" dedupe below
        // treats "Mortgage" and "mortgage" as the same bucket.
        const normalized = budget.category
            ? { ...budget, category: normalizeCategoryKey(budget.category, this) }
            : budget;
        // Dedupe is TARGET-aware: a tag budget only replaces the budget for
        // the same tag; a category budget only replaces the budget for the
        // same category. (Comparing categories alone made every tag budget
        // — category undefined — collide with every other tag budget.)
        if (normalized.tag) {
            const tagNeedle = String(normalized.tag).toLowerCase();
            data.categoryBudgets = data.categoryBudgets.filter(b =>
                String(b.tag || '').toLowerCase() !== tagNeedle
            );
        } else {
            const needle = String(normalized.category || '').toLowerCase();
            data.categoryBudgets = data.categoryBudgets.filter(b =>
                b.tag ? true : String(b.category || '').toLowerCase() !== needle
            );
        }
        const next = {
            id: crypto.randomUUID(),
            rollover: false,
            ...normalized,
            // Defensive: a full date here ('2026-07-03' > '2026-07') makes
            // the budget look not-started for its entire first month.
            startMonth: String(normalized.startMonth || monthKey()).slice(0, 7),
        };
        data.categoryBudgets.push(next);
        this._save();
        return next;
    }

    updateBudget(id, updates) {
        const data = this._load();
        if (!data.categoryBudgets) return;
        const idx = data.categoryBudgets.findIndex(b => b.id === id);
        if (idx === -1) return;
        if (updates && 'category' in updates && updates.category) {
            updates = { ...updates, category: normalizeCategoryKey(updates.category, this) };
        }
        const merged = { ...data.categoryBudgets[idx], ...updates };
        const err = validateBudget(merged);
        if (err) throw new Error(err);
        data.categoryBudgets[idx] = merged;
        this._save();
    }

    deleteBudget(id) {
        const data = this._load();
        if (!data.categoryBudgets) return;
        data.categoryBudgets = data.categoryBudgets.filter(b => b.id !== id);
        this._save();
    }

    /** Returns per-budget status array for a given 'YYYY-MM' (defaults to current). */
    getBudgetStatuses(asOfMonth = monthKey()) {
        const getBillSpend = (cat, mKey, monthExpenses) => this._billSpendForMonth(cat, mKey, monthExpenses);
        // Transfers (card payments, account moves) never count as spending;
        // interest charges count under the 'interest' category.
        return computeAllBudgetStatuses(this.getBudgets(), spendingExpenses(this.getExpenses()), asOfMonth, getBillSpend);
    }

    /** Top-line totals across all active budgets for the given month. */
    getBudgetTotals(asOfMonth = monthKey()) {
        return computeBudgetTotals(this.getBudgetStatuses(asOfMonth));
    }

    /**
     * Sum of bill amounts that occur in `monthKey` and are tagged with
     * the given expense category. Used by the budget engine to blend
     * committed bill spending into category budget totals.
     */
    _billSpendForMonth(category, mKey, monthExpenses = []) {
        return monthlyBillSpend(this._load(), category, mKey, monthExpenses);
    }

    // ─── Savings Goals ───────────────────────────────────────

    getSavingsGoals() {
        const data = this._load();
        if (!data.savingsGoals) data.savingsGoals = [];
        return data.savingsGoals;
    }

    addSavingsGoal(goal) {
        const data = this._load();
        if (!data.savingsGoals) data.savingsGoals = [];
        goal.id = crypto.randomUUID();
        goal.createdDate = new Date().toISOString();
        data.savingsGoals.push(goal);
        this._save();
        return goal;
    }

    updateSavingsGoal(id, updates) {
        const data = this._load();
        if (!data.savingsGoals) return;
        const idx = data.savingsGoals.findIndex(g => g.id === id);
        if (idx !== -1) {
            data.savingsGoals[idx] = { ...data.savingsGoals[idx], ...updates };
            this._save();
        }
    }

    deleteSavingsGoal(id) {
        const data = this._load();
        if (!data.savingsGoals) return;
        data.savingsGoals = data.savingsGoals.filter(g => g.id !== id);
        this._save();
    }

    /**
     * For each goal with a linkedAccountId, pull the account's current balance
     * into the goal's currentAmount. Returns the number of goals updated.
     */
    syncGoalsFromLinkedAccounts() {
        const data = this._load();
        if (!data.savingsGoals || !data.accounts) return 0;
        let updated = 0;
        for (const goal of data.savingsGoals) {
            if (!goal.linkedAccountId) continue;
            const acct = data.accounts.find(a => a.id === goal.linkedAccountId);
            if (!acct) continue;
            const newVal = Number(acct.balance) || 0;
            if (newVal !== goal.currentAmount) {
                goal.currentAmount = newVal;
                updated++;
            }
        }
        if (updated > 0) this._save();
        return updated;
    }

    // ─── Dashboard Layout ────────────────────────────────────

    getDashboardLayout() {
        const data = this._load();
        const defaultOrder = ['cashflow-hero', 'stats-grid', 'net-worth-trend', 'bills-trend', 'health-score', 'pay-periods', 'monthly-progress', 'upcoming-bills', 'spending-category', 'payment-sources', 'savings-goals', 'smart-insights'];
        if (!data.dashboardLayout) {
            return { order: [...defaultOrder], hidden: [] };
        }
        const layout = data.dashboardLayout;
        if (!layout.order) layout.order = [...defaultOrder];
        if (!layout.hidden) layout.hidden = [];
        for (const id of defaultOrder) {
            if (!layout.order.includes(id) && !layout.hidden.includes(id)) {
                layout.order.push(id);
            }
        }
        return layout;
    }

    updateDashboardLayout(layout) {
        this._load().dashboardLayout = layout;
        this._save();
    }

    resetDashboardLayout() {
        this._load().dashboardLayout = null;
        this._save();
    }

    // ─── Invites & Sharing ───────────────────────────────────

    getInvites() {
        const data = this._load();
        if (!data.invites) data.invites = [];
        return data.invites;
    }

    getSharedWith() {
        const data = this._load();
        if (!data.sharedWith) data.sharedWith = [];
        return data.sharedWith;
    }

    addInvite(invite) {
        const data = this._load();
        if (!data.invites) data.invites = [];
        if (!invite.id) invite.id = crypto.randomUUID();
        invite.status = invite.status || 'pending';
        invite.invitedAt = invite.invitedAt || new Date().toISOString();
        data.invites.push(invite);
        this._save();
        return invite;
    }

    updateInvite(id, updates) {
        const data = this._load();
        if (!data.invites) return;
        const idx = data.invites.findIndex(i => i.id === id);
        if (idx !== -1) {
            data.invites[idx] = { ...data.invites[idx], ...updates };
            this._save();
        }
    }

    deleteInvite(id) {
        const data = this._load();
        if (!data.invites) return;
        data.invites = data.invites.filter(i => i.id !== id);
        this._save();
    }

    acceptInvite(inviteId, inviteeUid, inviteeEmail) {
        const data = this._load();
        if (!data.invites) return null;
        const invite = data.invites.find(i => i.id === inviteId);
        if (!invite) return null;
        invite.status = 'accepted';
        invite.acceptedAt = new Date().toISOString();
        invite.inviteeUid = inviteeUid;
        if (!data.sharedWith) data.sharedWith = [];
        const existing = data.sharedWith.find(s => s.uid === inviteeUid);
        if (!existing) {
            data.sharedWith.push({
                uid: inviteeUid,
                email: inviteeEmail || invite.email,
                type: invite.type,
                permissions: invite.permissions,
                sharedAt: new Date().toISOString()
            });
        }
        this._save();
        return invite;
    }

    revokeAccess(uid) {
        const data = this._load();
        if (!data.sharedWith) return;
        data.sharedWith = data.sharedWith.filter(s => s.uid !== uid);
        if (data.invites) {
            data.invites.forEach(i => {
                if (i.inviteeUid === uid) i.status = 'revoked';
            });
        }
        this._save();
    }

    // Owner-side grant edit: change which budgets a share can see.
    // null = all budgets (including future ones); array = explicit allowlist.
    // The storage adapter re-derives the rules-visible sharedRoles map from
    // sharedWith on save, so this takes effect on the next snapshot fetch.
    setShareBudgetIds(uid, budgetIds) {
        const data = this._load();
        const entry = (data.sharedWith || []).find(s => s.uid === uid);
        if (!entry) return;
        entry.budgetIds = Array.isArray(budgetIds) ? budgetIds : null;
        this._save();
    }

    // Owner-side grant edit: change a share's role and scoping WITHOUT
    // revoking + re-inviting. sharedWith is the source of truth; the
    // storage adapter re-derives sharedWithUids/sharedWithEdit/sharedRoles
    // on save, so enforcement (Firestore rules + the snapshot gateway)
    // follows on the next fetch. `permissions` is kept in sync for legacy
    // readers: partner/full grants imply edit, everything else view.
    updateShareAccess(uid, { role, accountIds, budgetIds, canEditBudgets }) {
        const VALID_ROLES = ['companion', 'advisor', 'viewer', 'partner', 'full'];
        if (!VALID_ROLES.includes(role)) throw new Error('Invalid role');
        const data = this._load();
        const entry = (data.sharedWith || []).find(s => s.uid === uid);
        if (!entry) throw new Error('No share found for that user');
        entry.role = role;
        entry.accountIds = Array.isArray(accountIds) ? accountIds : null;
        entry.budgetIds = Array.isArray(budgetIds) ? budgetIds : null;
        entry.canEditBudgets = canEditBudgets === true;
        entry.permissions = (role === 'partner' || role === 'full') ? 'edit' : 'view';
        entry.roleChangedAt = new Date().toISOString();
        this._save();
        return entry;
    }

    // ─── Plaid Helpers ───────────────────────────────────────

    getPlaidItemIds() {
        const accounts = this.getAccounts();
        const ids = new Set();
        accounts.forEach(a => { if (a.plaidItemId) ids.add(a.plaidItemId); });
        const debts = this.getDebts();
        debts.forEach(d => { if (d.plaidItemId) ids.add(d.plaidItemId); });
        return [...ids];
    }

    getAccountsByPlaidItem(itemId) {
        return this.getAccounts().filter(a => a.plaidItemId === itemId);
    }

    // ─── Reset & Import/Export ────────────────────────────────

    resetData() {
        this._data = JSON.parse(JSON.stringify(defaultData));
        this._notify();
        this._storage.forceSave(this._data);
    }

    clearSampleData() {
        const data = this._load();
        data.bills = [];
        data.dependentBills = [];
        data.accounts = [];
        data.debts = [];
        data.taxDocuments = [];
        data.taxYears = [];
        data.taxDeductions = [];
        data.otherIncome = [];
        data.expenses = [];
        data.paidHistory = {};
        data.debtBudget = { totalMonthlyBudget: 0, strategy: 'avalanche' };
        this._save();
    }

    exportJSON() {
        return JSON.stringify(this._load(), null, 2);
    }

    importJSON(jsonStr) {
        try {
            const parsed = JSON.parse(jsonStr);
            this._data = parsed;
            const linksMigrated = migrateEntityLinks(this._data);
            this._notify();
            this._storage.forceSave(this._data);
            return true;
        } catch (e) {
            console.error('Invalid JSON:', e);
            return false;
        }
    }

    // ─── Notification Preferences ────────────────────────────

    getNotificationPreferences() {
        const data = this._load();
        return data.notificationPreferences || {
            enabled: false,
            reminderDays: 1,
            preferredTime: '09:00',
            includeAutoPay: false
        };
    }

    updateNotificationPreferences(updates) {
        const data = this._load();
        data.notificationPreferences = { ...data.notificationPreferences, ...updates };
        this._save();
    }

    // ─── Health-Score Settings ───────────────────────────────

    getHealthScoreSettings() {
        const data = this._load();
        return data.healthScoreSettings || { riskTolerance: 'balanced' };
    }

    updateHealthScoreSettings(updates) {
        const data = this._load();
        data.healthScoreSettings = { ...(data.healthScoreSettings || {}), ...updates };
        this._save();
    }

    // ─── Debt Repayment Strategy ─────────────────────────────
    getDebtStrategy() {
        const s = this._load().debtStrategy || {};
        return {
            monthlyPayment: s.monthlyPayment == null ? null : Number(s.monthlyPayment),
            rateScenario: s.rateScenario || 'current',
            includeTypes: Array.isArray(s.includeTypes) ? s.includeTypes : null,
            lumps: Array.isArray(s.lumps) ? s.lumps : [],
            perDebt: (s.perDebt && typeof s.perDebt === 'object') ? s.perDebt : {},
            notes: Array.isArray(s.notes) ? s.notes : [],
        };
    }

    updateDebtStrategy(updates) {
        const data = this._load();
        data.debtStrategy = { ...(data.debtStrategy || {}), ...updates };
        this._save();
    }
}

export const store = new Store();
