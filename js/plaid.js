/**
 * PennyHelm — Plaid Integration (Client-Side)
 *
 * Calls are dispatched through the active mode's `plaidTransport`:
 *   - cloud:    Firebase Cloud Functions (httpsCallable)
 *   - selfhost: POST /api/plaid/<name> against the local Express service
 *
 * Access tokens never touch the browser in either mode.
 */

import { mode, capabilities } from './mode/mode.js';
import { loadPlaidSdk } from './cloud-loader.js';
import { showToast } from './services/modal-manager.js';

// ─── Plaid Type → PennyHelm Type Mapping ───

function mapPlaidType(plaidType, plaidSubtype) {
    switch (plaidType) {
        case 'depository':
            if (plaidSubtype === 'checking') return { storeType: 'checking', entity: 'account' };
            return { storeType: 'savings', entity: 'account' }; // savings, hsa, cd, money market
        case 'credit':
            return { storeType: 'credit', entity: 'account' }; // sync engine auto-creates debt + bill
        case 'investment':
            return { storeType: 'investment', entity: 'account' };
        case 'loan':
            if (plaidSubtype === 'mortgage') return { storeType: 'property', entity: 'account' };
            // student, auto, personal → debt only
            return { storeType: mapLoanSubtype(plaidSubtype), entity: 'debt' };
        default:
            return { storeType: 'checking', entity: 'account' };
    }
}

function mapLoanSubtype(plaidSubtype) {
    switch (plaidSubtype) {
        case 'student': return 'student-loan';
        case 'auto': return 'auto-loan';
        default: return 'personal-loan';
    }
}

// ─── Mode-aware transport ───

function callFunction(name, data) {
    return mode().plaidTransport.call(name, data);
}

// ─── Connect Bank ───

/**
 * Opens Plaid Link, authenticates with a bank, imports accounts.
 * @param {Store} store - PennyHelm store instance
 * @param {Function} onComplete - Callback after accounts are imported (for UI refresh)
 */
export async function connectBank(store, onComplete) {
    if (!capabilities().plaid) {
        showToast('Bank connection is not available in this mode.', 'info');
        return;
    }

    try {
        // Step 0: Load Plaid Link script (cloud-only, on demand)
        await loadPlaidSdk();

        // Step 1: Get a link token from Cloud Function
        // Include redirect_uri for OAuth institutions (Chase, etc.) in production
        const oauthRedirectUri = window.location.origin + '/oauth';
        const { link_token } = await callFunction('createLinkToken', {
            redirect_uri: oauthRedirectUri,
        });

        // Step 2: Open Plaid Link
        const handler = Plaid.create({
            token: link_token,
            onSuccess: async (public_token, metadata) => {
                try {
                    // Step 3: Exchange public token via Cloud Function
                    // The cloud function also injects accounts server-side via
                    // a Firestore transaction as a safety net.
                    const result = await callFunction('exchangePublicToken', {
                        public_token,
                        institution_name: metadata.institution?.name || 'Unknown Bank',
                        institution_id: metadata.institution?.institution_id || null,
                    });

                    // Step 4: Reload store from Firestore to pick up server-side
                    // account injection (the Cloud Function writes accounts to
                    // userData via transaction). This ensures our in-memory data
                    // is current before we add anything on the client side.
                    await store.reloadFromServer();

                    // Step 5: Map Plaid accounts to PennyHelm format and add to store
                    // (deduplicates by plaidAccountId — safe if server already added them)
                    const imported = importPlaidAccounts(store, result.accounts, result.itemId);

                    // Step 6: Force immediate sync to Firestore (not debounced)
                    // This prevents a race condition where page refresh or
                    // setup flow could overwrite the data before debounced save fires.
                    await store.forceSyncNow();

                    // Step 7: Verify accounts actually persisted — if the store
                    // has no Plaid accounts for this item, the save may have been
                    // overwritten by a concurrent write. Reload and retry once.
                    const verifyAccounts = store.getAccounts().filter(a => a.plaidItemId === result.itemId);
                    const verifyDebts = store.getDebts().filter(d => d.plaidItemId === result.itemId);
                    if (verifyAccounts.length === 0 && verifyDebts.length === 0 && result.accounts.length > 0) {
                        console.warn('Plaid accounts missing after save — reloading and retrying...');
                        await store.reloadFromServer();
                        importPlaidAccounts(store, result.accounts, result.itemId);
                        await store.forceSyncNow();
                    }

                    const totalImported = store.getAccounts().filter(a => a.plaidItemId === result.itemId).length
                        + store.getDebts().filter(d => d.plaidItemId === result.itemId).length;

                    showToast(`Successfully connected ${result.institutionName}! ${totalImported} account(s) imported.`, 'success');

                    if (onComplete) onComplete();
                } catch (err) {
                    console.error('Plaid exchange error:', err);
                    // The cloud function may have succeeded (plaidItem created)
                    // even if the client-side save failed. Inform the user to
                    // try refreshing rather than re-linking.
                    showToast('Bank connection was saved but accounts may not have loaded. Please try refreshing connected balances, or contact support.', 'error');
                }
            },
            onEvent: (eventName, metadata) => {
                console.log('Plaid Link event:', eventName, metadata);
                if (eventName === 'ERROR') {
                    console.error('Plaid Link error details:', metadata);
                }
            },
            onExit: (err, metadata) => {
                if (err) {
                    console.warn('Plaid Link exited with error:', err);
                    console.warn('Plaid Link exit metadata:', metadata);
                }
            },
        });

        handler.open();
    } catch (err) {
        console.error('Plaid Link init error:', err);
        showToast('Failed to start bank connection. Please try again.', 'error');
    }
}

/**
 * Opens Plaid Link in "update mode" to request additional product consent
 * (investments, liabilities) for an existing Plaid item.
 * @param {Store} store - PennyHelm store instance
 * @param {string} itemId - Plaid item ID to update
 * @param {Function} onComplete - Callback after update completes
 */
export async function updateBankConsent(store, itemId, onComplete) {
    if (!capabilities().plaid) {
        showToast('Bank connection is not available in this mode.', 'info');
        return;
    }

    try {
        await loadPlaidSdk();

        const oauthRedirectUri = window.location.origin + '/oauth';
        const { link_token } = await callFunction('createUpdateLinkToken', {
            item_id: itemId,
            redirect_uri: oauthRedirectUri,
        });

        const handler = Plaid.create({
            token: link_token,
            onSuccess: async (public_token, metadata) => {
                // In update mode, no new public_token exchange is needed.
                // The existing access_token is updated with new consent.
                // Trigger a refresh to pull the newly consented data.
                try {
                    const result = await refreshPlaidBalances(store);
                    showToast(`Consent updated! Refreshed ${result.updated} account(s).`, 'success');
                    if (onComplete) onComplete();
                } catch (err) {
                    console.error('Post-consent refresh error:', err);
                    showToast('Consent updated, but refresh failed. Try clicking Refresh Connected Balances.', 'error');
                    if (onComplete) onComplete();
                }
            },
            onEvent: (eventName, metadata) => {
                console.log('Plaid Update event:', eventName, metadata);
            },
            onExit: (err, metadata) => {
                if (err) {
                    console.warn('Plaid Update exited with error:', err);
                }
            },
        });

        handler.open();
    } catch (err) {
        console.error('Plaid Update init error:', err);
        showToast('Failed to start consent update. Please try again.', 'error');
    }
}

// ─── Import Plaid Accounts ───

/**
 * Plaid often reports sibling cards at one issuer under the same name
 * (Chase returns both a Freedom Unlimited and a Sapphire Reserve as
 * "Ultimate Rewards®"). Two identically named accounts become two identically
 * named debts and two identically named payment bills, which nobody can tell
 * apart and which name-based linking can cross-wire. When a name collides —
 * within this batch or with a Plaid account already in the store — suffix the
 * last-4 mask. Returns { plaidAccountId → display name }.
 */
export function disambiguatePlaidNames(plaidAccounts, existingEntities = []) {
    const key = (n) => (n || '').toLowerCase().trim();
    const counts = {};
    const seenIds = new Set();
    for (const pa of plaidAccounts || []) {
        counts[key(pa.name)] = (counts[key(pa.name)] || 0) + 1;
        seenIds.add(pa.plaidAccountId);
    }
    for (const e of existingEntities || []) {
        if (!e.plaidAccountId || seenIds.has(e.plaidAccountId)) continue;
        // An existing account may already carry a mask suffix; compare its base name.
        const base = key((e.name || '').replace(/\s*••\s*\d{4}\s*$/, ''));
        counts[base] = (counts[base] || 0) + 1;
    }
    const out = {};
    for (const pa of plaidAccounts || []) {
        const k = key(pa.name);
        out[pa.plaidAccountId] = (counts[k] > 1 && pa.mask) ? `${pa.name} ••${pa.mask}` : pa.name;
    }
    return out;
}

function importPlaidAccounts(store, plaidAccounts, itemId) {
    const existingAccounts = store.getAccounts();
    const existingDebts = store.getDebts();
    const displayNames = disambiguatePlaidNames(plaidAccounts, [...existingAccounts, ...existingDebts]);
    let accountsAdded = 0;
    let debtsAdded = 0;

    for (const pa of plaidAccounts) {
        const { storeType, entity } = mapPlaidType(pa.type, pa.subtype);
        const displayName = displayNames[pa.plaidAccountId] || pa.name;

        // Deduplicate by plaidAccountId
        const existingAccount = existingAccounts.find(a => a.plaidAccountId === pa.plaidAccountId);
        const existingDebt = existingDebts.find(d => d.plaidAccountId === pa.plaidAccountId);

        if (entity === 'account') {
            if (existingAccount) {
                // Update existing account. Only touch the name while it is still
                // Plaid's raw name — a user rename must survive a re-link.
                const updates = {
                    balance: pa.balanceCurrent || 0,
                };
                if (!existingAccount.name || existingAccount.name === pa.name) updates.name = displayName;
                if (storeType === 'property') {
                    updates.amountOwed = pa.balanceCurrent || 0;
                    updates.balance = pa.balanceCurrent || 0; // For mortgages, current = owed
                }
                if (storeType === 'investment' && pa.holdings) {
                    updates.holdings = pa.holdings;
                }
                store.updateAccount(existingAccount.id, updates);
            } else {
                // Add new account
                const accountData = {
                    name: displayName,
                    type: storeType,
                    balance: pa.balanceCurrent || 0,
                    plaidAccountId: pa.plaidAccountId,
                    plaidItemId: itemId,
                    plaidInstitution: pa.institutionName,
                    plaidMask: pa.mask,
                };

                if (storeType === 'property') {
                    accountData.amountOwed = pa.balanceCurrent || 0;
                }

                // For investment accounts, include holdings
                if (storeType === 'investment' && pa.holdings) {
                    accountData.holdings = pa.holdings;
                }

                // For credit cards, use liability data if available
                if (storeType === 'credit') {
                    accountData._interestRate = pa.interestRate || 0;
                    accountData._minimumPayment = pa.minimumPayment || 0;
                    accountData._nextPaymentDueDate = pa.nextPaymentDueDate || null;
                    accountData._lastStatementBalance = pa.lastStatementBalance || null;
                }

                store.addAccount(accountData);
                accountsAdded++;
            }
        } else if (entity === 'debt') {
            if (existingDebt) {
                // Update existing debt with balance and liability data
                const debtUpdates = {
                    currentBalance: pa.balanceCurrent || 0,
                };
                if (!existingDebt.name || existingDebt.name === pa.name) debtUpdates.name = displayName;
                if (pa.interestRate != null) debtUpdates.interestRate = pa.interestRate;
                if (pa.minimumPayment != null) debtUpdates.minimumPayment = pa.minimumPayment;
                if (pa.nextPaymentDueDate) debtUpdates.nextPaymentDueDate = pa.nextPaymentDueDate;
                if (pa.lastPaymentDate) debtUpdates.lastPaymentDate = pa.lastPaymentDate;
                if (pa.lastPaymentAmount != null) debtUpdates.lastPaymentAmount = pa.lastPaymentAmount;
                if (pa.isOverdue != null) debtUpdates.isOverdue = pa.isOverdue;
                if (pa.lastStatementBalance != null) debtUpdates.lastStatementBalance = pa.lastStatementBalance;
                store.updateDebt(existingDebt.id, debtUpdates);
            } else {
                // Add as debt with liability data if available
                const debtData = {
                    name: displayName,
                    type: storeType,
                    currentBalance: pa.balanceCurrent || 0,
                    originalBalance: pa.originationPrincipal || pa.balanceCurrent || 0,
                    interestRate: pa.interestRate || 0,
                    minimumPayment: pa.minimumPayment || 0,
                    plaidAccountId: pa.plaidAccountId,
                    plaidItemId: itemId,
                    plaidInstitution: pa.institutionName,
                    notes: `Imported from ${pa.institutionName}`,
                };
                // Extra liability fields
                if (pa.nextPaymentDueDate) debtData.nextPaymentDueDate = pa.nextPaymentDueDate;
                if (pa.lastPaymentDate) debtData.lastPaymentDate = pa.lastPaymentDate;
                if (pa.lastPaymentAmount != null) debtData.lastPaymentAmount = pa.lastPaymentAmount;
                if (pa.isOverdue != null) debtData.isOverdue = pa.isOverdue;
                if (pa.lastStatementBalance != null) debtData.lastStatementBalance = pa.lastStatementBalance;
                if (pa.loanTerm) debtData.loanTerm = pa.loanTerm;
                if (pa.maturityDate) debtData.maturityDate = pa.maturityDate;
                if (pa.interestRateType) debtData.interestRateType = pa.interestRateType;
                if (pa.originationDate) debtData.originationDate = pa.originationDate;
                if (pa.loanStatus) debtData.loanStatus = pa.loanStatus;
                if (pa.servicerName) debtData.servicerName = pa.servicerName;
                store.addDebt(debtData);
                debtsAdded++;
            }
        }
    }

    return { accounts: accountsAdded, debts: debtsAdded };
}

// ─── Refresh Plaid Balances ───

/**
 * Refresh balances for all Plaid-connected items.
 * @param {Store} store - PennyHelm store instance
 * @returns {Object} Summary of updates
 */
export async function refreshPlaidBalances(store) {
    const itemIds = store.getPlaidItemIds();
    if (itemIds.length === 0) {
        return { updated: 0, errors: 0 };
    }

    let totalUpdated = 0;
    let totalErrors = 0;

    for (const itemId of itemIds) {
        try {
            const result = await callFunction('refreshBalances', { item_id: itemId });

            // Update accounts
            const existingAccounts = store.getAccounts();
            const existingDebts = store.getDebts();

            for (const pa of result.accounts) {
                let updated = false;

                // Check accounts
                const acct = existingAccounts.find(a => a.plaidAccountId === pa.plaidAccountId);
                if (acct) {
                    const updates = { balance: pa.balanceCurrent || 0 };
                    if (acct.type === 'property') {
                        updates.amountOwed = pa.balanceCurrent || 0;
                    }
                    if ((acct.type === 'investment' || acct.type === 'retirement') && pa.holdings) {
                        updates.holdings = pa.holdings;
                    }
                    store.updateAccount(acct.id, updates);
                    updated = true;
                }

                // Check debts — find by plaidAccountId OR via the account's linkedDebtId
                // (sync engine auto-creates debts for credit cards without plaidAccountId)
                const debt = existingDebts.find(d => d.plaidAccountId === pa.plaidAccountId)
                    || (acct?.linkedDebtId ? existingDebts.find(d => d.id === acct.linkedDebtId) : null);
                if (debt) {
                    const debtUpdates = { currentBalance: pa.balanceCurrent || 0 };
                    // Only update fields that the user hasn't manually overridden
                    if (pa.interestRate != null && !debt.manualOverrides?.interestRate) debtUpdates.interestRate = pa.interestRate;
                    if (pa.minimumPayment != null && !debt.manualOverrides?.minimumPayment) debtUpdates.minimumPayment = pa.minimumPayment;
                    if (pa.nextPaymentDueDate && !debt.manualOverrides?.nextPaymentDueDate) debtUpdates.nextPaymentDueDate = pa.nextPaymentDueDate;
                    if (pa.lastPaymentDate) debtUpdates.lastPaymentDate = pa.lastPaymentDate;
                    if (pa.lastPaymentAmount != null) debtUpdates.lastPaymentAmount = pa.lastPaymentAmount;
                    if (pa.isOverdue != null) debtUpdates.isOverdue = pa.isOverdue;
                    if (pa.lastStatementBalance != null) debtUpdates.lastStatementBalance = pa.lastStatementBalance;
                    // Ensure debt has plaidAccountId for future refreshes
                    if (!debt.plaidAccountId && pa.plaidAccountId) debtUpdates.plaidAccountId = pa.plaidAccountId;
                    store.updateDebt(debt.id, debtUpdates);
                    updated = true;
                }

                if (updated) totalUpdated++;
            }
        } catch (err) {
            console.error(`Failed to refresh item ${itemId}:`, err);
            totalErrors++;
        }
    }

    return { updated: totalUpdated, errors: totalErrors };
}

/**
 * Check if any Plaid items are connected
 * @param {Store} store
 * @returns {boolean}
 */
export function hasPlaidConnections(store) {
    return store.getPlaidItemIds().length > 0;
}

// ─── Transaction Sync ───

/**
 * Sync transactions from Plaid-connected accounts as expenses.
 * Only fetches transactions since last sync (or last 30 days if first sync).
 * Deduplicates by plaidTransactionId.
 * @param {Store} store - PennyHelm store instance
 * @returns {Object} { imported, total }
 */
export async function syncPlaidTransactions(store) {
    if (!capabilities().plaid) return { imported: 0, total: 0 };
    if (!hasPlaidConnections(store)) return { imported: 0, total: 0 };

    const lastSync = store.getLastTransactionSync();
    const now = new Date();

    // Calculate start date: last sync or 30 days ago
    let startDate;
    if (lastSync) {
        // Go back 1 extra day from last sync to catch any late-posting transactions
        const lastSyncDate = new Date(lastSync);
        lastSyncDate.setDate(lastSyncDate.getDate() - 1);
        startDate = lastSyncDate.toISOString().slice(0, 10);
    } else {
        // First sync — last 90 days (historical backfill to feed CashFlow charts)
        startDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    }

    const endDate = now.toISOString().slice(0, 10);

    try {
        const result = await callFunction('syncTransactions', {
            start_date: startDate,
            end_date: endDate,
        });

        const imported = store.importPlaidTransactions(result.transactions || []);
        store.setLastTransactionSync(now.toISOString());

        return { imported, total: (result.transactions || []).length };
    } catch (err) {
        console.error('Transaction sync error:', err);
        return { imported: 0, total: 0, error: err.message };
    }
}

/**
 * Check if a transaction sync should run (once per day max).
 * @param {Store} store
 * @returns {boolean}
 */
export function shouldSyncTransactions(store) {
    if (!hasPlaidConnections(store)) return false;
    const lastSync = store.getLastTransactionSync();
    if (!lastSync) return true;
    const lastSyncDate = new Date(lastSync);
    const now = new Date();
    // Sync if last sync was more than 20 hours ago
    return (now.getTime() - lastSyncDate.getTime()) > 20 * 60 * 60 * 1000;
}

// ─── Recurring Transactions (Bill / Income Detection) ───

/**
 * Fetches Plaid's detected recurring streams for every connected item and
 * returns a merged list. This is an on-demand call (the user explicitly clicks
 * "Detect bills from bank") so we don't burn quota on silent refreshes.
 *
 * @param {Store} store
 * @returns {Promise<{ outflows: Array, inflows: Array, errors: Array }>}
 */
export async function fetchRecurringTransactions(store) {
    if (!capabilities().plaid) {
        return { outflows: [], inflows: [], errors: [{ message: 'Plaid not available in this mode.' }] };
    }
    if (!hasPlaidConnections(store)) {
        return { outflows: [], inflows: [], errors: [] };
    }

    const itemIds = store.getPlaidItemIds();
    const allOutflows = [];
    const allInflows = [];
    const errors = [];

    // Intentionally sequential: Plaid recommends spacing these out, and we
    // want the first CREDITS_EXHAUSTED to surface quickly if the user has hit
    // the quota — no point hammering on remaining items.
    for (const itemId of itemIds) {
        try {
            const result = await callFunction('getRecurringTransactions', { item_id: itemId });
            allOutflows.push(...(result.outflows || []));
            allInflows.push(...(result.inflows || []));
        } catch (err) {
            console.error(`Recurring fetch failed for item ${itemId}:`, err);
            errors.push({
                itemId,
                code: err.code || 'unknown',
                message: err.message || 'Unknown error',
            });
        }
    }

    return { outflows: allOutflows, inflows: allInflows, errors };
}

/**
 * Map Plaid's recurring frequency enum to PennyHelm's bill frequency string.
 * Plaid values: WEEKLY, BIWEEKLY, SEMI_MONTHLY, MONTHLY, ANNUALLY, UNKNOWN.
 * @param {string} plaidFreq
 * @returns {string}
 */
export function mapRecurringFrequency(plaidFreq) {
    switch ((plaidFreq || '').toUpperCase()) {
        case 'WEEKLY': return 'weekly';
        case 'BIWEEKLY': return 'biweekly';
        case 'SEMI_MONTHLY': return 'semi-monthly';
        case 'ANNUALLY': return 'yearly';
        case 'MONTHLY':
        default: return 'monthly';
    }
}

/**
 * Extract a sensible due-day-of-month from a recurring stream.
 * Prefers predictedNextDate; falls back to lastDate; defaults to 1.
 * @param {Object} stream
 * @returns {number} 1-31
 */
export function extractDueDay(stream) {
    const iso = stream.predictedNextDate || stream.lastDate;
    if (!iso) return 1;
    const d = new Date(iso + 'T00:00:00');
    const day = d.getDate();
    return Number.isFinite(day) && day >= 1 && day <= 31 ? day : 1;
}
