import { formatCurrency, escapeHtml, getOrdinal } from '../utils.js';
import { openModal, closeModal, refreshPage } from '../app.js';
import { openInlineCategoryPicker } from '../inline-category-picker.js';
import { getAllExpenseCategories, getCategoryLabel, getCategoryColor as getExpenseCategoryHex, normalizeCategoryKey } from '../expense-categories.js';
import { expandBillOccurrences, buildPayPeriods, getMonthlyMultiplier, frequencyToMonthly, calculateBillMonthlyAmount, getBillPaidBucket, sumRemainingBills, addDays, getOverdueCarryForwards, spendingExpenses, getPeriodDef, computePeriodSummary } from '../services/financial-service.js';
import { defaultPeriodLength, dependentPayFrequency } from '../services/pay-schedule-service.js';
import { renderCashflowSankey } from './cashflow-sankey.js';
import { hasPlaidConnections, fetchRecurringTransactions, mapRecurringFrequency, extractDueDay } from '../plaid.js';
import { capabilities } from '../mode/mode.js';
import { EXPENSE_CATEGORIES, renderCategoryOptions, mountSearchableCategoryPicker } from '../expense-categories.js';
import { showToast, confirmModal } from '../services/modal-manager.js';

const MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DAYS_OF_WEEK = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

let billsViewMode = 'paycheck'; // 'paycheck', 'month', or 'cashflow'
let cfPeriodOffset = 0; // For cashflow view pay period navigation
let cashflowPeriod = 'month'; // 'month' | 'quarter' | 'year' — mirrors the dashboard toggle
let billsPeriodOffset = 0; // By-Paycheck view: pay-period navigation (0 = current period)
let billsMonthOffset = 0; // By-Month view: month navigation (0 = current month)
// Persisted across re-renders — multi-select (ctrl/shift/long-press) triggers a
// full renderBills, which used to reset the filter chips back to Unpaid
// mid-selection.
let billsActiveFilter = 'unpaid';
let billsSortCol = 'dueDay';
let billsSortDir = 'asc';
let selectedBillIds = new Set();
let selectionMode = false; // Mobile multi-select mode
let billsOwnerFilter = 'all'; // 'all', 'user', or 'dependent'

export function renderBills(container, store) {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    // Apply any pending auto-ticks before reading paid state (no-op unless
    // the auto-tick setting is enabled).
    store.reconcileAutoPayBills(now);
    const userName = store.getUserName();
    const depName = store.getDependentName();
    const depEnabled = store.isDependentEnabled();
    const rawBills = store.getBills();
    const sources = store.getPaymentSources();

    // Filter bills by owner
    const allBills = billsOwnerFilter === 'all'
        ? rawBills
        : rawBills.filter(b => (b.owner || 'user') === billsOwnerFilter);

    // Determine the pay period for the paycheck view, honoring the navigation
    // offset. Pull a WIDE pay-date window (the default only spans a few months)
    // so the user can page many paychecks forward and back.
    const payDates = store.getPayDates(); // default window — feeds the cashflow view
    const navStart = new Date(now.getFullYear(), now.getMonth() - 12, 1).toISOString().slice(0, 10);
    const navEnd = new Date(now.getFullYear(), now.getMonth() + 18, 1).toISOString().slice(0, 10);
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    // Whose paychecks define the period: the partner's own schedule when viewing
    // their bills (#16), else the user's. `periodSchedule.fallback` flags a partner
    // view that had to borrow the user's schedule because none is set for them.
    const periodSchedule = store.getPayDatesFor(billsOwnerFilter, navStart, navEnd);
    const sorted = [...periodSchedule.dates].sort((a, b) => a - b);
    const openPeriodDays = defaultPeriodLength(periodSchedule.schedule?.frequency) - 1;

    // Find the period containing today, then step by the offset (clamped to range).
    let curPeriodIdx = sorted.findIndex((pStart, i) => {
        const pEnd = sorted[i + 1] ? addDays(sorted[i + 1], -1) : addDays(pStart, openPeriodDays);
        return today >= pStart && today <= pEnd;
    });
    if (curPeriodIdx === -1) curPeriodIdx = 0;
    const maxPeriodIdx = Math.max(0, sorted.length - 1);
    let periodIdx = curPeriodIdx + billsPeriodOffset;
    if (periodIdx < 0) periodIdx = 0;
    if (periodIdx > maxPeriodIdx) periodIdx = maxPeriodIdx;
    billsPeriodOffset = periodIdx - curPeriodIdx; // re-clamp the stored offset

    let periodStart = null, periodEnd = null, periodLabel = '';
    if (sorted.length) {
        periodStart = sorted[periodIdx];
        periodEnd = sorted[periodIdx + 1] ? addDays(sorted[periodIdx + 1], -1) : addDays(periodStart, openPeriodDays);
        const dateOpts = { month: 'short', day: 'numeric' };
        periodLabel = `${periodStart.toLocaleDateString('en-US', dateOpts)} – ${periodEnd.toLocaleDateString('en-US', dateOpts)}`;
    }
    const canPrevPeriod = periodIdx > 0;
    const canNextPeriod = periodIdx < maxPeriodIdx;
    const showingCurrentPeriod = billsPeriodOffset === 0;

    // The month being viewed. Month view honors its own offset; paycheck view
    // follows the selected period's start month (paid state still buckets per
    // occurrence via _paidYear/_paidMonth, so this is only the fallback bucket).
    const monthNavDate = new Date(year, month + billsMonthOffset, 1);
    const viewYear = billsViewMode === 'month'
        ? monthNavDate.getFullYear()
        : (periodStart ? periodStart.getFullYear() : year);
    const viewMonth = billsViewMode === 'month'
        ? monthNavDate.getMonth()
        : (periodStart ? periodStart.getMonth() : month);
    // "Are we looking at the live period/month?" — gates the overdue banner so it
    // never shows while paging into past/future periods.
    const atCurrentView = billsViewMode === 'month' ? billsMonthOffset === 0
        : billsViewMode === 'paycheck' ? billsPeriodOffset === 0 : true;

    // Separate regular vs periodic (yearly/semi-annual) bills
    const allRegularBills = allBills.filter(b => b.frequency !== 'yearly' && b.frequency !== 'semi-annual');
    const allPeriodicBills = allBills.filter(b => b.frequency === 'yearly' || b.frequency === 'semi-annual');

    // Helper: check if a periodic bill is due in a date range
    function isPeriodicBillDueInRange(bill, rangeStart, rangeEnd) {
        if (bill.dueMonth == null) return false;
        const startYear = rangeStart.getFullYear();
        const endYear = rangeEnd.getFullYear();
        const months = [bill.dueMonth];
        if (bill.frequency === 'semi-annual') months.push((bill.dueMonth + 6) % 12);
        for (const m of months) {
            for (let y = startYear; y <= endYear + 1; y++) {
                const dueDate = new Date(y, m, bill.dueDay);
                if (dueDate >= rangeStart && dueDate <= rangeEnd) return true;
            }
        }
        return false;
    }

    // Helper: check if a periodic bill is due in a given month
    function isPeriodicBillDueInMonth(bill, checkYear, checkMonth) {
        if (bill.dueMonth == null) return false;
        if (bill.frequency === 'yearly') return bill.dueMonth === checkMonth;
        if (bill.frequency === 'semi-annual') {
            const secondMonth = (bill.dueMonth + 6) % 12;
            return bill.dueMonth === checkMonth || secondMonth === checkMonth;
        }
        return false;
    }

    // Get pay dates in the viewed month for expansion
    const payDatesInMonth = sorted.filter(d => d.getFullYear() === viewYear && d.getMonth() === viewMonth);

    // Filter bills based on view mode, expanding recurring bills into individual occurrences
    let bills, periodicBills;
    if (billsViewMode === 'paycheck' && periodStart && periodEnd) {
        const payDatesInPeriod = sorted.filter(d => d >= periodStart && d <= periodEnd);

        const expandedBills = [];
        allRegularBills.forEach(b => {
            if (b.frozen) return;
            const expanded = expandBillOccurrences(b, periodStart, periodEnd, payDatesInPeriod);
            if (expanded !== null) {
                expandedBills.push(...expanded);
            } else {
                // Tag monthly bills with the month they're actually due (_paidYear/_paidMonth)
                // so paid status buckets by the due month, not the month being viewed. This
                // stops a pay period that straddles a month boundary from recording/reading the
                // paid flag under the wrong month (e.g. paying a late end-of-month bill on the
                // 1st would otherwise make next month's instance look already paid).
                const dueThisMonth = new Date(periodStart.getFullYear(), periodStart.getMonth(), b.dueDay);
                const dueNextMonth = new Date(periodStart.getFullYear(), periodStart.getMonth() + 1, b.dueDay);
                if (dueThisMonth >= periodStart && dueThisMonth <= periodEnd) {
                    expandedBills.push({ ...b, _paidYear: dueThisMonth.getFullYear(), _paidMonth: dueThisMonth.getMonth() });
                } else if (dueNextMonth >= periodStart && dueNextMonth <= periodEnd) {
                    expandedBills.push({ ...b, _paidYear: dueNextMonth.getFullYear(), _paidMonth: dueNextMonth.getMonth() });
                }
            }
        });
        bills = expandedBills;

        periodicBills = allPeriodicBills.filter(b => !b.frozen && isPeriodicBillDueInRange(b, periodStart, periodEnd));
    } else if (billsViewMode === 'month') {
        const monthStart = new Date(viewYear, viewMonth, 1);
        const monthEnd = new Date(viewYear, viewMonth + 1, 0);

        const expandedBills = [];
        allRegularBills.forEach(b => {
            const expanded = expandBillOccurrences(b, monthStart, monthEnd, payDatesInMonth);
            if (expanded !== null) {
                expandedBills.push(...expanded);
            } else {
                expandedBills.push(b);
            }
        });
        bills = expandedBills;
        periodicBills = allPeriodicBills;
    } else {
        bills = allRegularBills;
        periodicBills = allPeriodicBills;
    }

    // Get unique categories. Bills with a blank category get an explicit
    // "Uncategorized" chip instead of rendering an unlabeled empty pill.
    const categories = [...new Set(allBills.map(b => (b.category || '').trim()).filter(Boolean))].sort();
    const hasUncategorized = allBills.some(b => !b.category || !String(b.category).trim());

    // Resolve the persisted filter against the chips actually rendered in this
    // view (a category can disappear, and Frozen only exists in month view).
    const validFilters = ['unpaid', 'all', ...categories];
    if (hasUncategorized) validFilters.push('__uncategorized__');
    if (billsViewMode === 'month') validFilters.push('frozen');
    if (!validFilters.includes(billsActiveFilter)) billsActiveFilter = 'unpaid';
    const activeFilter = billsActiveFilter;

    const viewLabel = billsViewMode === 'paycheck' && periodLabel
        ? `Current Paycheck (${periodLabel})`
        : 'Full Month';

    // Render Cashflow view if selected
    if (billsViewMode === 'cashflow') {
        renderCashflowView(container, store, allBills, sources, categories, year, month, payDates);
        return;
    }

    // Build page title based on owner filter
    const pageTitle = billsOwnerFilter === 'dependent' ? `${escapeHtml(depName)}'s Bills`
        : billsOwnerFilter === 'user' ? `${escapeHtml(userName)}'s Bills`
        : 'All Bills';

    // Bills that went unpaid last month surface here instead of silently
    // vanishing at the month rollover. Rows carry _paidYear/_paidMonth for
    // the missed month, so their paid toggle resolves LAST month's bucket.
    const overdueBills = atCurrentView
        ? getOverdueCarryForwards(allRegularBills, (id, py, pm) => store.isBillPaid(id, py, pm), now)
        : [];
    const overdueMonthName = overdueBills.length > 0
        ? new Date(overdueBills[0]._overdueFrom.year, overdueBills[0]._overdueFrom.month, 1).toLocaleDateString('en-US', { month: 'long' })
        : '';
    const overdueTotal = overdueBills.reduce((s, b) => s + (b.amount || 0), 0);

    const showImportFromBank = capabilities().plaid && hasPlaidConnections(store);

    // Period navigation bar (paycheck + month views) — page between paychecks or
    // between months to preview upcoming bills and amounts, or review past ones.
    let periodNavHtml = '';
    if (billsViewMode === 'paycheck' || billsViewMode === 'month') {
        const isMonth = billsViewMode === 'month';
        const prevId = isMonth ? 'month-prev' : 'period-prev';
        const nextId = isMonth ? 'month-next' : 'period-next';
        const todayId = isMonth ? 'month-today' : 'period-today';
        const canPrev = isMonth ? true : canPrevPeriod;
        const canNext = isMonth ? true : canNextPeriod;
        const atCur = isMonth ? billsMonthOffset === 0 : showingCurrentPeriod;
        const mainLabel = isMonth
            ? monthNavDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
            : (periodLabel || 'No pay schedule set');
        const rel = isMonth
            ? (billsMonthOffset === 0 ? 'This month' : billsMonthOffset === 1 ? 'Next month' : billsMonthOffset === -1 ? 'Last month' : billsMonthOffset > 0 ? `${billsMonthOffset} months ahead` : `${-billsMonthOffset} months back`)
            : (billsPeriodOffset === 0 ? 'This paycheck' : billsPeriodOffset === 1 ? 'Next paycheck' : billsPeriodOffset === -1 ? 'Previous paycheck' : billsPeriodOffset > 0 ? `${billsPeriodOffset} paychecks ahead` : `${-billsPeriodOffset} paychecks back`);
        const disabledStyle = 'disabled style="opacity:0.3;cursor:default;"';
        // Partner view: say whose paychecks the periods follow, and point at the
        // Income page when the partner has no schedule of their own yet.
        let scheduleNote = '';
        if (!isMonth && billsOwnerFilter === 'dependent' && depEnabled) {
            scheduleNote = periodSchedule.fallback
                ? `<div style="font-size:11px;color:var(--text-muted);flex-basis:100%;">Showing ${escapeHtml(userName)}'s paychecks &middot; <a href="#income" style="color:var(--accent);">set ${escapeHtml(depName)}'s pay schedule</a> to see theirs</div>`
                : `<div style="font-size:11px;color:var(--text-muted);flex-basis:100%;">${escapeHtml(depName)}'s paychecks (${escapeHtml((periodSchedule.schedule.frequency || '').replace('semimonthly', 'semi-monthly'))})</div>`;
        }
        periodNavHtml = `
        <div class="flex-align-center gap-8" style="margin-bottom:16px;flex-wrap:wrap;">
            <button class="btn-icon" id="${prevId}" ${!canPrev ? disabledStyle : ''} title="Previous">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
            </button>
            <div style="min-width:180px;text-align:center;">
                <div style="font-weight:700;font-size:14px;">${mainLabel}</div>
                <div style="font-size:11px;color:var(--text-muted);">${rel}</div>
            </div>
            <button class="btn-icon" id="${nextId}" ${!canNext ? disabledStyle : ''} title="Next">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
            ${!atCur ? `<button class="btn btn-secondary btn-sm" id="${todayId}" style="font-size:11px;padding:2px 10px;">${isMonth ? 'This month' : 'Current'}</button>` : ''}
            ${scheduleNote}
        </div>`;
    }

    container.innerHTML = `
        <div class="page-header">
            <div>
                <h2>${pageTitle}</h2>
                <div class="subtitle">${billsViewMode === 'paycheck' ? `${bills.length} bills this period${periodicBills.length > 0 ? ` + ${periodicBills.length} annual/semi-annual` : ''}` : `${allRegularBills.length} bills + ${allPeriodicBills.length} annual/semi-annual &middot; ${allBills.filter(b => b.frozen).length} frozen`}</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
                ${showImportFromBank ? '<button class="btn btn-secondary" id="import-from-bank-btn" title="Detect recurring bills from your linked bank accounts">Import from bank</button>' : ''}
                <button class="btn btn-primary" id="add-bill-btn">+ Add Bill</button>
            </div>
        </div>

        <div class="view-tabs">
            <button class="view-tab${billsViewMode === 'paycheck' ? ' active' : ''}" id="view-paycheck">By Paycheck</button>
            <button class="view-tab${billsViewMode === 'month' ? ' active' : ''}" id="view-month">By Month</button>
            <button class="view-tab${billsViewMode === 'cashflow' ? ' active' : ''}" id="view-cashflow">Cashflow</button>
        </div>

        ${periodNavHtml}

        ${depEnabled ? `
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:16px;flex-wrap:wrap;">
            <select class="form-select" id="owner-filter" style="font-size:12px;padding:4px 8px;min-width:140px;">
                <option value="all" ${billsOwnerFilter === 'all' ? 'selected' : ''}>All Bills</option>
                <option value="user" ${billsOwnerFilter === 'user' ? 'selected' : ''}>${escapeHtml(userName)}'s Bills</option>
                <option value="dependent" ${billsOwnerFilter === 'dependent' ? 'selected' : ''}>${escapeHtml(depName)}'s Bills</option>
            </select>
        </div>
        ` : ''}

        <div class="filters" id="filters">
            <button class="filter-chip${activeFilter === 'unpaid' ? ' active' : ''}" data-filter="unpaid" style="border-color:var(--red);color:var(--red);">Unpaid</button>
            <button class="filter-chip${activeFilter === 'all' ? ' active' : ''}" data-filter="all">All</button>
            ${categories.map(c => `<button class="filter-chip${activeFilter === c ? ' active' : ''}" data-filter="${escapeHtml(c)}">${escapeHtml(getCategoryLabel(c, store))}</button>`).join('')}
            ${hasUncategorized ? `<button class="filter-chip${activeFilter === '__uncategorized__' ? ' active' : ''}" data-filter="__uncategorized__" style="color:var(--text-muted);">Uncategorized</button>` : ''}
            ${billsViewMode === 'month' ? `<button class="filter-chip${activeFilter === 'frozen' ? ' active' : ''}" data-filter="frozen" style="border-color:var(--blue);color:var(--blue);">Frozen</button>` : ''}
        </div>

        ${overdueBills.length > 0 ? `
        <div style="margin-bottom:24px;">
            <div class="flex-between" style="margin-bottom:8px;">
                <h3 style="font-size:15px;font-weight:600;color:var(--red);">
                    Overdue from ${overdueMonthName}
                    <span style="font-size:11px;font-weight:400;margin-left:8px;color:var(--text-muted);">${overdueBills.length} bill${overdueBills.length !== 1 ? 's' : ''} &middot; ${formatCurrency(overdueTotal)} &middot; marking paid resolves ${overdueMonthName}</span>
                </h3>
                <button class="btn btn-secondary btn-sm" id="overdue-dismiss-all" title="Mark every bill below as paid for ${overdueMonthName}">Mark all as ${overdueMonthName} paid</button>
            </div>
            <div class="table-wrapper bills-table" style="border-color:color-mix(in oklab, var(--red) 35%, var(--border));">
                <table>
                    <thead>
                        <tr>
                            <th>Paid</th>
                            <th>Name</th>
                            <th>Amount</th>
                            <th>Category</th>
                            <th>Was Due</th>
                            <th>Payment Source</th>
                            <th>Status</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody id="overdue-tbody">
                        ${renderBillRows(overdueBills, store, year, month, depEnabled, userName, depName)}
                    </tbody>
                </table>
            </div>
        </div>
        ` : ''}

        <div class="table-wrapper bills-table">
            <table>
                <thead>
                    <tr>
                        <th>Paid</th>
                        <th data-sort="name">Name <span class="sort-arrow${billsSortCol === 'name' ? ' active' : ''}">${billsSortCol === 'name' ? (billsSortDir === 'asc' ? '▲' : '▼') : '▲'}</span></th>
                        <th data-sort="amount">Amount <span class="sort-arrow${billsSortCol === 'amount' ? ' active' : ''}">${billsSortCol === 'amount' ? (billsSortDir === 'asc' ? '▲' : '▼') : '▲'}</span></th>
                        <th data-sort="category">Category <span class="sort-arrow${billsSortCol === 'category' ? ' active' : ''}">${billsSortCol === 'category' ? (billsSortDir === 'asc' ? '▲' : '▼') : '▲'}</span></th>
                        <th data-sort="dueDay">Due Day <span class="sort-arrow${billsSortCol === 'dueDay' ? ' active' : ''}">${billsSortCol === 'dueDay' ? (billsSortDir === 'asc' ? '▲' : '▼') : '▲'}</span></th>
                        <th>Payment Source</th>
                        <th data-sort="status">Status <span class="sort-arrow${billsSortCol === 'status' ? ' active' : ''}">${billsSortCol === 'status' ? (billsSortDir === 'asc' ? '▲' : '▼') : '▲'}</span></th>
                        <th>Actions</th>
                    </tr>
                </thead>
                <tbody id="bills-tbody">
                    ${renderBillRows(sortBills(filterBills(bills, activeFilter, store, viewYear, viewMonth), store, viewYear, viewMonth), store, viewYear, viewMonth, depEnabled, userName, depName)}
                </tbody>
            </table>
        </div>

        ${periodicBills.length > 0 || billsViewMode === 'month' ? `
        <div style="margin-top:24px;">
            <h3 style="font-size:15px;font-weight:600;margin-bottom:8px;color:var(--text-secondary);">
                Annual &amp; Semi-Annual Bills
                ${billsViewMode === 'paycheck' && periodicBills.length > 0 ? '<span style="font-size:11px;font-weight:400;margin-left:8px;color:var(--accent);">Due this period</span>' : ''}
                ${billsViewMode === 'month' ? `<span style="font-size:11px;font-weight:400;margin-left:8px;color:var(--text-muted);">${allPeriodicBills.filter(b => !b.frozen).length} total</span>` : ''}
            </h3>
            <div class="table-wrapper bills-table">
                <table>
                    <thead>
                        <tr>
                            <th>Paid</th>
                            <th>Name</th>
                            <th>Amount</th>
                            <th>Category</th>
                            <th>Due Date</th>
                            <th>Payment Source</th>
                            <th>Status</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody id="periodic-bills-tbody">
                        ${renderBillRows(sortBills(filterBills(periodicBills, activeFilter, store, viewYear, viewMonth), store, viewYear, viewMonth), store, viewYear, viewMonth, depEnabled, userName, depName)}
                    </tbody>
                </table>
            </div>
        </div>
        ` : ''}

        ${(() => {
            // Bills are already expanded into occurrences. Sum only the ones still
            // unpaid so this reads as what's left to pay this period — matching the
            // unpaid bill table above (same paid logic, via the shared
            // sumRemainingBills service helper, which is unit-tested).
            const isPaidFn = (id, py, pm, key) => store.isBillPaid(id, py, pm, key);
            const regularTotal = sumRemainingBills(bills, isPaidFn, viewYear, viewMonth);
            const periodicDueTotal = billsViewMode === 'paycheck'
                ? sumRemainingBills(periodicBills, isPaidFn, viewYear, viewMonth)
                : sumRemainingBills(allPeriodicBills.filter(b => isPeriodicBillDueInMonth(b, viewYear, viewMonth)), isPaidFn, viewYear, viewMonth);
            const grandTotal = regularTotal + periodicDueTotal;
            return `
        <div class="card mt-16">
            <div class="flex-between">
                <span style="font-size:13px;color:var(--text-secondary);">${billsViewMode === 'paycheck' ? 'Remaining Bills This Period' : 'Remaining Bills'}</span>
                <span class="font-bold">${formatCurrency(regularTotal)}</span>
            </div>
            ${periodicDueTotal > 0 ? `
            <div class="flex-between" style="margin-top:6px;">
                <span style="font-size:13px;color:var(--text-secondary);">Annual/Semi-Annual Due ${billsViewMode === 'paycheck' ? 'This Period' : 'This Month'}</span>
                <span class="font-bold" style="color:var(--accent);">${formatCurrency(periodicDueTotal)}</span>
            </div>
            <div class="flex-between" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">
                <span style="font-size:13px;font-weight:600;">Total</span>
                <span class="font-bold">${formatCurrency(grandTotal)}</span>
            </div>
            ` : ''}
        </div>`;
        })()}

        ${(() => {
            if (!selectionMode && selectedBillIds.size === 0) return '<div id="selection-bar" style="display:none;"></div>';
            const selectedBills = [...selectedBillIds].map(id => allBills.find(b => b.id === id)).filter(Boolean);
            const bySource = {};
            selectedBills.forEach(b => {
                const src = b.paymentSource || 'No Source';
                if (!bySource[src]) bySource[src] = 0;
                bySource[src] += b.amount;
            });
            const sourceEntries = Object.entries(bySource).sort((a, b) => a[0].localeCompare(b[0]));
            const grandTotal = selectedBills.reduce((s, b) => s + b.amount, 0);
            const visibleBillIds = [...bills, ...periodicBills].map(b => b.id);
            const allSelected = visibleBillIds.length > 0 && visibleBillIds.every(id => selectedBillIds.has(id));
            return `<div id="selection-bar" class="selection-bar">
                <div class="selection-bar-actions">
                    <span class="selection-count">${selectedBillIds.size} selected</span>
                    <button class="btn btn-sm btn-secondary" id="select-all-btn">${allSelected ? 'Deselect All' : 'Select All'}</button>
                    <button class="btn btn-sm btn-primary" id="clear-selection">Done</button>
                </div>
                <div class="selection-bar-totals">
                    ${sourceEntries.map(([src, total]) => `<div class="selection-source"><span class="source-name">${escapeHtml(src)}</span><span class="source-total">${formatCurrency(total)}</span></div>`).join('')}
                    ${selectedBillIds.size > 0 ? `<div class="selection-grand-total"><span class="total-label">Total</span><span class="total-amount">${formatCurrency(grandTotal)}</span></div>` : ''}
                </div>
            </div>`;
        })()}
    `;

    // Owner filter dropdown
    const ownerFilter = container.querySelector('#owner-filter');
    if (ownerFilter) {
        ownerFilter.addEventListener('change', () => {
            billsOwnerFilter = ownerFilter.value;
            billsPeriodOffset = 0; // periods may follow a different schedule now
            renderBills(container, store);
        });
    }

    // View toggle events
    container.querySelector('#view-paycheck').addEventListener('click', () => {
        billsViewMode = 'paycheck';
        billsPeriodOffset = 0;
        renderBills(container, store);
    });
    container.querySelector('#view-month').addEventListener('click', () => {
        billsViewMode = 'month';
        billsMonthOffset = 0;
        renderBills(container, store);
    });
    container.querySelector('#view-cashflow').addEventListener('click', () => {
        billsViewMode = 'cashflow';
        cfPeriodOffset = 0;
        renderBills(container, store);
    });

    // Period navigation (paycheck view: step by pay period; month view: by month)
    const bindNav = (id, fn) => {
        const el = container.querySelector('#' + id);
        if (el && !el.disabled) el.addEventListener('click', () => { fn(); renderBills(container, store); });
    };
    bindNav('period-prev', () => { billsPeriodOffset--; });
    bindNav('period-next', () => { billsPeriodOffset++; });
    bindNav('period-today', () => { billsPeriodOffset = 0; });
    bindNav('month-prev', () => { billsMonthOffset--; });
    bindNav('month-next', () => { billsMonthOffset++; });
    bindNav('month-today', () => { billsMonthOffset = 0; });

    // Event: Add bill
    container.querySelector('#add-bill-btn').addEventListener('click', () => {
        showBillForm(store, sources, categories, null, depEnabled, userName, depName);
    });

    // Event: Import from bank (Plaid recurring detection)
    const importBtn = container.querySelector('#import-from-bank-btn');
    if (importBtn) {
        importBtn.addEventListener('click', () => {
            showRecurringImportModal(store, sources, categories, depEnabled, userName, depName);
        });
    }

    // Event: Filter chips
    container.querySelectorAll('.filter-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            container.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            const filter = chip.dataset.filter;
            billsActiveFilter = filter; // survives the re-renders multi-select triggers
            const tbody = container.querySelector('#bills-tbody');
            tbody.innerHTML = renderBillRows(sortBills(filterBills(bills, filter, store, viewYear, viewMonth), store, viewYear, viewMonth), store, viewYear, viewMonth, depEnabled, userName, depName);
            attachRowEvents(tbody, store, allBills, sources, categories, viewYear, viewMonth, depEnabled, userName, depName);
            attachSelectionEvents(tbody);
            // Also filter periodic bills section
            const periodicTbody = container.querySelector('#periodic-bills-tbody');
            if (periodicTbody) {
                periodicTbody.innerHTML = renderBillRows(sortBills(filterBills(periodicBills, filter, store, viewYear, viewMonth), store, viewYear, viewMonth), store, viewYear, viewMonth, depEnabled, userName, depName);
                attachRowEvents(periodicTbody, store, allBills, sources, categories, viewYear, viewMonth, depEnabled, userName, depName);
                attachSelectionEvents(periodicTbody);
            }
        });
    });

    // Sort header clicks
    container.querySelectorAll('th[data-sort]').forEach(th => {
        th.addEventListener('click', () => {
            const col = th.dataset.sort;
            if (billsSortCol === col) {
                billsSortDir = billsSortDir === 'asc' ? 'desc' : 'asc';
            } else {
                billsSortCol = col;
                billsSortDir = 'asc';
            }
            renderBills(container, store);
        });
    });

    // Multi-select: Ctrl/Cmd+click, Shift+click, or long-press (mobile) on rows
    function attachSelectionEvents(tbody) {
        tbody.querySelectorAll('tr[data-bill-id]').forEach(tr => {
            let longPressTimer = null;
            let touchStartX = 0;
            let touchStartY = 0;

            // Long press for mobile
            tr.addEventListener('touchstart', (e) => {
                if (e.target.closest('button, input, label, a, .toggle')) return;
                touchStartX = e.touches[0].clientX;
                touchStartY = e.touches[0].clientY;
                longPressTimer = setTimeout(() => {
                    // Vibrate if supported
                    if (navigator.vibrate) navigator.vibrate(50);
                    selectionMode = true;
                    const billId = tr.dataset.billId;
                    if (selectedBillIds.has(billId)) {
                        selectedBillIds.delete(billId);
                    } else {
                        selectedBillIds.add(billId);
                    }
                    renderBills(container, store);
                }, 500);
            }, { passive: true });

            tr.addEventListener('touchmove', (e) => {
                // Cancel long press if finger moves too much
                if (longPressTimer) {
                    const moveX = Math.abs(e.touches[0].clientX - touchStartX);
                    const moveY = Math.abs(e.touches[0].clientY - touchStartY);
                    if (moveX > 10 || moveY > 10) {
                        clearTimeout(longPressTimer);
                        longPressTimer = null;
                    }
                }
            }, { passive: true });

            tr.addEventListener('touchend', () => {
                if (longPressTimer) {
                    clearTimeout(longPressTimer);
                    longPressTimer = null;
                }
            });

            tr.addEventListener('touchcancel', () => {
                if (longPressTimer) {
                    clearTimeout(longPressTimer);
                    longPressTimer = null;
                }
            });

            // Tap to select when in selection mode (mobile)
            tr.addEventListener('click', (e) => {
                // Don't select when clicking on interactive elements
                if (e.target.closest('button, input, label, a, .toggle')) return;

                const billId = tr.dataset.billId;

                // If in selection mode, toggle on tap
                if (selectionMode) {
                    e.preventDefault();
                    if (selectedBillIds.has(billId)) {
                        selectedBillIds.delete(billId);
                    } else {
                        selectedBillIds.add(billId);
                    }
                    renderBills(container, store);
                    return;
                }

                // Desktop: Ctrl/Cmd+click or Shift+click
                if (!e.ctrlKey && !e.metaKey && !e.shiftKey) return;

                e.preventDefault();

                if (e.shiftKey && selectedBillIds.size > 0) {
                    // Shift+click: select range from last selected to this row
                    const allRows = [...container.querySelectorAll('tr[data-bill-id]')];
                    const allIds = allRows.map(r => r.dataset.billId);
                    const lastSelected = [...selectedBillIds].pop();
                    const lastIdx = allIds.indexOf(lastSelected);
                    const curIdx = allIds.indexOf(billId);
                    if (lastIdx !== -1 && curIdx !== -1) {
                        const [start, end] = lastIdx < curIdx ? [lastIdx, curIdx] : [curIdx, lastIdx];
                        for (let i = start; i <= end; i++) {
                            selectedBillIds.add(allIds[i]);
                        }
                    }
                    selectionMode = true;
                } else {
                    // Ctrl/Cmd+click: toggle individual
                    if (selectedBillIds.has(billId)) {
                        selectedBillIds.delete(billId);
                    } else {
                        selectedBillIds.add(billId);
                    }
                    selectionMode = true;
                }
                renderBills(container, store);
            });
        });
    }
    attachSelectionEvents(container.querySelector('#bills-tbody'));
    const periodicTbodyForSelect = container.querySelector('#periodic-bills-tbody');
    if (periodicTbodyForSelect) attachSelectionEvents(periodicTbodyForSelect);

    // Select All button
    const selectAllBtn = container.querySelector('#select-all-btn');
    if (selectAllBtn) {
        selectAllBtn.addEventListener('click', () => {
            const visibleBillIds = [...bills, ...periodicBills].map(b => b.id);
            const allSelected = visibleBillIds.every(id => selectedBillIds.has(id));
            if (allSelected) {
                visibleBillIds.forEach(id => selectedBillIds.delete(id));
            } else {
                visibleBillIds.forEach(id => selectedBillIds.add(id));
            }
            renderBills(container, store);
        });
    }

    // Clear/Done selection button
    const clearBtn = container.querySelector('#clear-selection');
    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            selectedBillIds.clear();
            selectionMode = false;
            renderBills(container, store);
        });
    }

    // Attach row events (viewed month drives the paid bucket for the main +
    // periodic tables; overdue rows carry their own missed-month bucket).
    attachRowEvents(container.querySelector('#bills-tbody'), store, rawBills, sources, categories, viewYear, viewMonth, depEnabled, userName, depName);
    const periodicTbody = container.querySelector('#periodic-bills-tbody');
    if (periodicTbody) {
        attachRowEvents(periodicTbody, store, rawBills, sources, categories, viewYear, viewMonth, depEnabled, userName, depName);
    }
    const overdueTbody = container.querySelector('#overdue-tbody');
    if (overdueTbody) {
        attachRowEvents(overdueTbody, store, rawBills, sources, categories, year, month, depEnabled, userName, depName);
    }
    const overdueDismissAll = container.querySelector('#overdue-dismiss-all');
    if (overdueDismissAll) {
        overdueDismissAll.addEventListener('click', () => {
            overdueBills.forEach(b => store.setBillPaid(b.id, b._paidYear, b._paidMonth, true));
            renderBills(container, store);
        });
    }
}

function filterBills(bills, filter, store = null, year = null, month = null) {
    if (filter === 'all') return bills;
    if (filter === 'frozen') return bills.filter(b => b.frozen);
    if (filter === 'unpaid') {
        if (!store || year === null || month === null) return bills;
        return bills.filter(b => {
            const [py, pm] = getBillPaidBucket(b, year, month);
            return !b.frozen && !store.isBillPaid(b.id, py, pm, b._occurrenceKey);
        });
    }
    if (filter === '__uncategorized__') return bills.filter(b => !b.category || !String(b.category).trim());
    return bills.filter(b => (b.category || '').trim() === filter);
}

function sortBills(bills, store, year, month) {
    const sorted = [...bills];
    const dir = billsSortDir === 'asc' ? 1 : -1;

    sorted.sort((a, b) => {
        let cmp = 0;
        switch (billsSortCol) {
            case 'name':
                cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
                break;
            case 'amount':
                cmp = (a.amount || 0) - (b.amount || 0);
                break;
            case 'category':
                cmp = (a.category || '').toLowerCase().localeCompare((b.category || '').toLowerCase());
                break;
            case 'dueDay': {
                // Sort by occurrence date if expanded, otherwise by due day
                const dayA = a._occurrenceDate ? a._occurrenceDate.getDate() : (a.dueDay || 0);
                const dayB = b._occurrenceDate ? b._occurrenceDate.getDate() : (b.dueDay || 0);
                cmp = dayA - dayB;
                break;
            }
            case 'status': {
                const statusOrder = (bill) => {
                    if (bill.frozen) return 2;
                    const [py, pm] = getBillPaidBucket(bill, year, month);
                    if (store.isBillPaid(bill.id, py, pm, bill._occurrenceKey)) return 1;
                    return 0; // unpaid first
                };
                cmp = statusOrder(a) - statusOrder(b);
                break;
            }
        }
        return cmp * dir;
    });

    return sorted;
}

function renderBillRows(bills, store, year, month, depEnabled = false, userName = 'User', depName = 'Dependent') {
    return bills.map(bill => {
        const [paidYear, paidMonth] = getBillPaidBucket(bill, year, month);
        const isPaid = store.isBillPaid(bill.id, paidYear, paidMonth, bill._occurrenceKey);
        const statusClass = bill.frozen ? 'status-frozen' : isPaid ? 'status-paid' : 'status-unpaid';
        const statusText = bill.frozen ? 'FROZEN' : isPaid ? 'Paid' : bill._overdueFrom ? 'Overdue' : 'Unpaid';
        const isLinked = !!bill.linkedDebtId;
        const isDepBill = bill.owner === 'dependent';
        const isCovering = isDepBill && bill.userCovering;
        // Unified category set: bill.category is an expense-category key
        const catLabel = bill.category && String(bill.category).trim() ? getCategoryLabel(bill.category, store) : '';
        const catHex = catLabel ? getExpenseCategoryHex(bill.category, store) : null;

        return `
            <tr data-bill-id="${bill.id}" data-occurrence-key="${bill._occurrenceKey || ''}" style="${isPaid ? 'opacity:0.6;' : ''}${bill.frozen ? 'opacity:0.5;' : ''}" class="${selectedBillIds.has(bill.id) ? 'bill-selected' : ''}">
                <td>
                    <label class="toggle">
                        <input type="checkbox" ${isPaid ? 'checked' : ''} ${bill.frozen ? 'disabled' : ''} data-bill-id="${bill.id}" data-occurrence-key="${bill._occurrenceKey || ''}" data-paid-year="${paidYear}" data-paid-month="${paidMonth}" class="paid-toggle">
                        <span class="toggle-slider"></span>
                    </label>
                </td>
                <td>
                    <div style="font-weight:600;">
                        ${escapeHtml(bill.name)}
                        ${depEnabled && isDepBill ? `<span style="display:inline-block;margin-left:6px;font-size:9px;padding:1px 5px;background:var(--purple)15;color:var(--purple);border:1px solid var(--purple)40;border-radius:3px;vertical-align:middle;font-weight:600;" title="${escapeHtml(depName)}'s bill">${escapeHtml(depName)}</span>` : ''}
                        ${isCovering ? `<span style="display:inline-block;margin-left:4px;font-size:9px;padding:1px 5px;background:var(--orange)15;color:var(--orange);border:1px solid var(--orange)40;border-radius:3px;vertical-align:middle;font-weight:600;" title="${escapeHtml(userName)} covering">Covering</span>` : ''}
                        ${isLinked ? '<span style="display:inline-block;margin-left:6px;font-size:10px;padding:1px 6px;background:var(--accent)15;color:var(--accent);border:1px solid var(--accent)40;border-radius:4px;vertical-align:middle;" title="Linked to debt">&#128279; Linked</span>' : ''}
                        ${bill.excludeFromTotal ? '<span style="display:inline-block;margin-left:4px;font-size:9px;padding:1px 5px;background:var(--yellow-bg);color:var(--yellow);border:1px solid var(--yellow);border-radius:3px;vertical-align:middle;font-weight:600;letter-spacing:0.3px;" title="Excluded from bill totals">EXCL</span>' : ''}
                    </div>
                    ${bill.notes ? `<div style="font-size:11px;color:var(--text-muted);">${escapeHtml(bill.notes)}</div>` : ''}
                </td>
                <td class="font-bold">${bill.amount > 0 ? formatCurrency(bill.amount) : '-'}${bill.frequency === 'per-paycheck' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">every check</div>' : bill.frequency === 'twice-monthly' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">2x/month</div>' : bill.frequency === 'weekly' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">weekly</div>' : bill.frequency === 'biweekly' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">biweekly</div>' : bill.frequency === 'yearly' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">yearly</div>' : bill.frequency === 'semi-annual' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">semi-annual</div>' : bill.frequency === 'every-4-weeks' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">every 4 weeks</div>' : bill.frequency === 'every-2-months' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">every 2 months</div>' : bill.frequency === 'one-time' ? '<div style="font-size:10px;color:var(--text-muted);font-weight:400;">one time</div>' : bill.frequency === 'custom' ? `<div style="font-size:10px;color:var(--text-muted);font-weight:400;">every ${Math.max(1, Math.trunc(Number(bill.interval) || 1))} ${(bill.intervalUnit || 'months').replace(/s$/, '')}${Math.max(1, Math.trunc(Number(bill.interval) || 1)) > 1 ? 's' : ''}</div>` : ''}</td>
                <td class="bill-category-cell" data-bill-id="${bill.id}" style="cursor:pointer;" title="Click to change category"><span class="badge"${catHex ? ` style="background:color-mix(in oklab, ${catHex} 18%, transparent);color:${catHex};"` : ' style="color:var(--text-muted);font-style:italic;"'}>${catLabel ? escapeHtml(catLabel) : 'Uncategorized'}</span></td>
                <td>${bill._overdueFrom ? `<span style="font-size:11px;color:var(--red);font-weight:600;">${MONTH_ABBR[bill._overdueFrom.month]} ${bill._overdueFrom.day}</span>` : bill._occurrenceDate ? `<span style="font-size:11px;color:var(--blue);">${DAYS_OF_WEEK[bill._occurrenceDate.getDay()]} ${MONTH_ABBR[bill._occurrenceDate.getMonth()]} ${bill._occurrenceDate.getDate()}</span>` : bill.frequency === 'per-paycheck' ? '<span style="font-size:11px;color:var(--accent);">Every check</span>' : bill.frequency === 'twice-monthly' ? '<span style="font-size:11px;color:var(--accent);">1st &amp; last check</span>' : bill.frequency === 'weekly' ? `<span style="font-size:11px;color:var(--blue);">Every ${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][bill.dueDay % 7] || 'week'}</span>` : bill.frequency === 'biweekly' ? `<span style="font-size:11px;color:var(--blue);">Every other ${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][bill.dueDay % 7] || 'week'}</span>` : bill.frequency === 'every-4-weeks' ? '<span style="font-size:11px;color:var(--blue);">Every 4 weeks</span>' : bill.frequency === 'one-time' && bill.anchorDate ? `<span style="font-size:11px;color:var(--blue);">${new Date(bill.anchorDate + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</span>` : bill.frequency === 'custom' ? `<span style="font-size:11px;color:var(--blue);">Every ${Math.max(1, Math.trunc(Number(bill.interval) || 1))} ${(bill.intervalUnit || 'months').replace(/s$/, '')}${Math.max(1, Math.trunc(Number(bill.interval) || 1)) > 1 ? 's' : ''}</span>` : `${bill.dueDay}${getOrdinal(bill.dueDay)}${(bill.frequency === 'yearly' || bill.frequency === 'semi-annual' || bill.frequency === 'every-2-months') && bill.dueMonth != null ? ` <span style="font-size:10px;color:var(--text-muted);">${bill.frequency === 'every-2-months' ? MONTH_ABBR[bill.dueMonth] + '/alt' : MONTH_ABBR[bill.dueMonth]}${bill.frequency === 'semi-annual' ? '/' + MONTH_ABBR[(bill.dueMonth + 6) % 12] : ''}</span>` : ''}`}</td>
                <td style="font-size:12px;">
                    ${escapeHtml(bill.paymentSource || '-')}
                    ${bill.autoPay ? '<span style="display:inline-block;margin-left:4px;font-size:9px;padding:1px 5px;background:var(--green)18;color:var(--green);border:1px solid var(--green)40;border-radius:3px;vertical-align:middle;font-weight:600;letter-spacing:0.3px;">AUTO</span>' : ''}
                </td>
                <td><span class="${statusClass}">${statusText}</span></td>
                <td>
                    <div style="display:flex;gap:4px;">
                        <button class="btn-icon edit-bill" data-bill-id="${bill.id}" title="Edit">
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                        </button>
                        <button class="btn-icon delete-bill" data-bill-id="${bill.id}" title="Delete" style="color:var(--red);">
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');
}

function attachRowEvents(tbody, store, bills, sources, categories, year, month, depEnabled, userName, depName) {
    // Paid toggles
    tbody.querySelectorAll('.paid-toggle').forEach(toggle => {
        toggle.addEventListener('change', () => {
            const occKey = toggle.dataset.occurrenceKey || undefined;
            // Bucket by the bill's own due month (set at render time) so a pay period
            // crossing a month boundary records the paid flag under the correct month.
            const py = toggle.dataset.paidYear != null ? parseInt(toggle.dataset.paidYear, 10) : year;
            const pm = toggle.dataset.paidMonth != null ? parseInt(toggle.dataset.paidMonth, 10) : month;
            store.toggleBillPaid(toggle.dataset.billId, py, pm, occKey);
            refreshPage();
        });
    });

    // Edit buttons
    tbody.querySelectorAll('.edit-bill').forEach(btn => {
        btn.addEventListener('click', () => {
            const bill = bills.find(b => b.id === btn.dataset.billId);
            if (bill) showBillForm(store, sources, categories, bill, depEnabled, userName, depName);
        });
    });

    // Delete buttons
    tbody.querySelectorAll('.delete-bill').forEach(btn => {
        btn.addEventListener('click', async () => {
            const bill = bills.find(b => b.id === btn.dataset.billId);
            const isLinked = bill && bill.linkedDebtId;
            const msg = isLinked
                ? 'This bill is synced with a debt. Deleting it will remove the sync but keep the debt. Continue?'
                : 'Delete this bill?';
            if (await confirmModal({ title: 'Delete bill', message: msg, confirmLabel: 'Delete', danger: true })) {
                store.deleteBill(btn.dataset.billId);
                refreshPage();
            }
        });
    });

    // Inline category picker — click a bill's category cell to get a
    // floating searchable picker. Reuses the same helper as Expenses.
    // Unified set: the same expense categories Budgets and Rules use.
    const billItems = Object.entries(getAllExpenseCategories(store)).map(([key, c]) => ({
        key,
        label: c.label,
        group: c.group || 'Custom',
        color: c.color,
    }));

    tbody.querySelectorAll('.bill-category-cell').forEach(cell => {
        cell.addEventListener('click', (e) => {
            // The <tr> has its own click listener for row-selection mode;
            // stop here so Ctrl+click on the category cell doesn't
            // accidentally start a selection.
            e.stopPropagation();
            const id = cell.dataset.billId;
            const bill = bills.find(b => b.id === id);
            if (!bill) return;
            openInlineCategoryPicker(cell, {
                items: billItems,
                currentKey: bill.category || '',
                onPick: (name) => {
                    if (name && name !== bill.category) {
                        store.updateBill(id, { category: name });
                        refreshPage();
                    }
                },
            });
        });
    });
}

// Render grouped category dropdown HTML — the UNIFIED expense-category set
// (same list Budgets and Rules use). Options carry display labels; the save
// path resolves labels back to canonical keys.
function renderCategoryDropdown(store) {
    const groups = {};
    for (const [key, cat] of Object.entries(getAllExpenseCategories(store))) {
        const group = cat.group || 'Custom';
        if (!groups[group]) groups[group] = [];
        groups[group].push({ key, label: cat.label || key, color: cat.color || '#94a3b8' });
    }
    return Object.entries(groups).map(([group, cats]) => `
            <div class="category-group">
                <div class="category-group-header">${escapeHtml(group)}</div>
                ${cats.map(cat => `
                    <div class="category-option" data-category="${escapeHtml(cat.label)}" data-color="${cat.color}">
                        <span class="category-dot" style="background:${cat.color}"></span>
                        ${escapeHtml(cat.label)}
                    </div>
                `).join('')}
            </div>
        `).join('');
}

// Resolve a typed/picked category label to its canonical key, creating a
// custom expense category for brand-new labels so Budgets and Rules can use
// them immediately.
function ensureCategoryKey(store, value) {
    const trimmed = String(value || '').trim();
    if (!trimmed) return '';
    const key = normalizeCategoryKey(trimmed, store);
    if (getAllExpenseCategories(store)[key]) return key;
    try {
        return store.addCustomExpenseCategory({ name: trimmed, color: '#94a3b8' }).key;
    } catch (e) {
        return key;
    }
}

// Setup category picker event handlers
function setupCategoryPicker() {
    const input = document.getElementById('bill-category');
    const dropdown = document.getElementById('category-dropdown');
    const toggle = document.getElementById('category-picker-toggle');
    if (!input || !dropdown || !toggle) return;

    // Toggle dropdown on button click
    toggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropdown.classList.toggle('open');
        if (dropdown.classList.contains('open')) {
            filterCategoryOptions('');
        }
    });

    // Filter as user types
    input.addEventListener('input', () => {
        dropdown.classList.add('open');
        filterCategoryOptions(input.value);
    });

    // Focus shows dropdown
    input.addEventListener('focus', () => {
        dropdown.classList.add('open');
        filterCategoryOptions(input.value);
    });

    // Select category on click
    dropdown.querySelectorAll('.category-option').forEach(opt => {
        opt.addEventListener('click', () => {
            input.value = opt.dataset.category;
            dropdown.classList.remove('open');
        });
    });

    // Close on outside click
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.category-picker-wrapper') && !e.target.closest('.category-dropdown')) {
            dropdown.classList.remove('open');
        }
    });
}

// Filter category options based on search text
function filterCategoryOptions(search) {
    const dropdown = document.getElementById('category-dropdown');
    if (!dropdown) return;

    const term = search.toLowerCase().trim();
    let anyVisible = false;

    dropdown.querySelectorAll('.category-group').forEach(group => {
        let groupVisible = false;
        group.querySelectorAll('.category-option').forEach(opt => {
            const name = opt.dataset.category.toLowerCase();
            const visible = !term || name.includes(term);
            opt.style.display = visible ? '' : 'none';
            if (visible) groupVisible = true;
        });
        group.style.display = groupVisible ? '' : 'none';
        if (groupVisible) anyVisible = true;
    });

    // Show "no results" message if needed
    let noResults = dropdown.querySelector('.no-results');
    if (!anyVisible && term) {
        if (!noResults) {
            noResults = document.createElement('div');
            noResults.className = 'no-results';
            noResults.style.cssText = 'padding:12px;color:var(--text-secondary);font-size:13px;text-align:center;';
            noResults.textContent = 'No matching categories. Type to use custom value.';
            dropdown.appendChild(noResults);
        }
        noResults.style.display = '';
    } else if (noResults) {
        noResults.style.display = 'none';
    }
}

// Exported so the calendar can open a pre-filled add form on day click
// (issue #13). `prefill` merges over the defaults when adding a new bill.
export function showBillForm(store, sources, categories, existingBill = null, depEnabled = false, userName = 'User', depName = 'Dependent', prefill = null) {
    const isEdit = !!existingBill;
    const bill = existingBill || {
        name: '', amount: 0, category: '', dueDay: 1,
        frequency: 'monthly', paymentSource: '', frozen: false,
        autoPay: false, excludeFromTotal: false, notes: '',
        owner: billsOwnerFilter === 'dependent' ? 'dependent' : 'user',
        userCovering: false,
        ...(prefill || {})
    };
    const billOwner = bill.owner || 'user';
    const isDepBill = billOwner === 'dependent';

    const formHtml = `
        ${depEnabled ? `
        <div class="form-row">
            <div class="form-group">
                <label>Bill Owner</label>
                <select class="form-select" id="bill-owner">
                    <option value="user" ${billOwner === 'user' ? 'selected' : ''}>${escapeHtml(userName)}</option>
                    <option value="dependent" ${billOwner === 'dependent' ? 'selected' : ''}>${escapeHtml(depName)}</option>
                </select>
            </div>
            <div class="form-group" id="bill-covering-group" style="${isDepBill ? '' : 'display:none;'}">
                <label>&nbsp;</label>
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;padding:8px 0;" title="${escapeHtml(userName)} is covering this bill for ${escapeHtml(depName)}">
                    <input type="checkbox" id="bill-covering" ${bill.userCovering ? 'checked' : ''}> ${escapeHtml(userName)} covering
                </label>
            </div>
        </div>
        ` : ''}
        <div class="form-group">
            <label>Bill Name</label>
            <input type="text" class="form-input" id="bill-name" value="${escapeHtml(bill.name)}">
        </div>
        <div class="form-row">
            <div class="form-group">
                <label>Amount</label>
                <input type="number" class="form-input" id="bill-amount" step="0.01" value="${bill.amount}">
            </div>
            <div class="form-group" id="bill-due-group" style="${bill.frequency === 'weekly' || bill.frequency === 'biweekly' || bill.frequency === 'every-4-weeks' || bill.frequency === 'per-paycheck' || bill.frequency === 'twice-monthly' || bill.frequency === 'one-time' || bill.frequency === 'custom' ? 'display:none;' : ''}">
                <label>Due Day of Month</label>
                <input type="number" class="form-input" id="bill-due" min="1" max="31" value="${bill.dueDay}">
            </div>
            <div class="form-group" id="bill-anchor-group" style="${bill.frequency === 'every-4-weeks' || bill.frequency === 'one-time' || bill.frequency === 'custom' ? '' : 'display:none;'}">
                <label id="bill-anchor-label">${bill.frequency === 'one-time' ? 'Due Date' : bill.frequency === 'custom' ? 'First Due Date' : 'A Date This Bill Is Due'}</label>
                <input type="date" class="form-input" id="bill-anchor" value="${escapeHtml(bill.anchorDate || '')}">
                <div style="font-size:11px;color:var(--text-muted);margin-top:4px;" id="bill-anchor-hint">${bill.frequency === 'one-time' ? 'This bill is due once, on this date.' : bill.frequency === 'custom' ? 'The schedule repeats from this date.' : 'Any known due date — it anchors the 4-week cycle.'}</div>
            </div>
            <div class="form-group" id="bill-dayofweek-group" style="${bill.frequency === 'weekly' || bill.frequency === 'biweekly' ? '' : 'display:none;'}">
                <label>Day of Week</label>
                <select class="form-select" id="bill-dayofweek">
                    <option value="0" ${bill.dueDay === 0 ? 'selected' : ''}>Sunday</option>
                    <option value="1" ${bill.dueDay === 1 || (!bill.dueDay && bill.frequency !== 'weekly' && bill.frequency !== 'biweekly') ? 'selected' : ''}>Monday</option>
                    <option value="2" ${bill.dueDay === 2 ? 'selected' : ''}>Tuesday</option>
                    <option value="3" ${bill.dueDay === 3 ? 'selected' : ''}>Wednesday</option>
                    <option value="4" ${bill.dueDay === 4 ? 'selected' : ''}>Thursday</option>
                    <option value="5" ${bill.dueDay === 5 ? 'selected' : ''}>Friday</option>
                    <option value="6" ${bill.dueDay === 6 ? 'selected' : ''}>Saturday</option>
                </select>
            </div>
        </div>
        <div class="form-group" id="bill-duemonth-group" style="${bill.frequency === 'yearly' || bill.frequency === 'semi-annual' || bill.frequency === 'every-2-months' ? '' : 'display:none;'}">
            <label id="bill-duemonth-label">${bill.frequency === 'semi-annual' ? 'First Due Month (repeats 6 months later)' : bill.frequency === 'every-2-months' ? 'A Month This Bill Is Due (repeats every 2 months)' : 'Due Month'}</label>
            <select class="form-select" id="bill-duemonth">
                ${['January','February','March','April','May','June','July','August','September','October','November','December'].map((m, i) =>
                    `<option value="${i}" ${(bill.dueMonth || 0) === i ? 'selected' : ''}>${m}</option>`
                ).join('')}
            </select>
        </div>
        <div class="form-row" id="bill-interval-group" style="${bill.frequency === 'custom' ? '' : 'display:none;'}">
            <div class="form-group">
                <label>Repeats Every</label>
                <input type="number" class="form-input" id="bill-interval" min="1" step="1" value="${Math.max(1, Math.trunc(Number(bill.interval) || 1))}">
            </div>
            <div class="form-group">
                <label>&nbsp;</label>
                <select class="form-select" id="bill-interval-unit">
                    <option value="days" ${bill.intervalUnit === 'days' ? 'selected' : ''}>Day(s)</option>
                    <option value="weeks" ${bill.intervalUnit === 'weeks' ? 'selected' : ''}>Week(s)</option>
                    <option value="months" ${!bill.intervalUnit || bill.intervalUnit === 'months' ? 'selected' : ''}>Month(s)</option>
                    <option value="years" ${bill.intervalUnit === 'years' ? 'selected' : ''}>Year(s)</option>
                </select>
            </div>
        </div>
        <div class="form-row">
            <div class="form-group" style="position:relative;">
                <label>Category</label>
                <div class="category-picker-wrapper">
                    <input type="text" class="form-input" id="bill-category" placeholder="Search or select..."
                           value="${escapeHtml(bill.category ? getCategoryLabel(bill.category, store) : '')}" autocomplete="off">
                    <button type="button" class="category-picker-btn" id="category-picker-toggle">▼</button>
                </div>
                <div class="category-dropdown" id="category-dropdown">
                    ${renderCategoryDropdown(store)}
                </div>
            </div>
            <div class="form-group">
                <label>Payment Source</label>
                <select class="form-select" id="bill-source">
                    <option value="">None</option>
                    ${sources.map(s => `<option value="${escapeHtml(s)}" ${bill.paymentSource === s ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}
                </select>
            </div>
        </div>
        <div class="form-row">
            <div class="form-group">
                <label>Frequency</label>
                <select class="form-select" id="bill-frequency">
                    <option value="monthly" ${bill.frequency === 'monthly' ? 'selected' : ''}>Monthly</option>
                    <option value="per-paycheck" ${bill.frequency === 'per-paycheck' ? 'selected' : ''}>Per Paycheck</option>
                    <option value="twice-monthly" ${bill.frequency === 'twice-monthly' ? 'selected' : ''}>2x/Month (1st &amp; last check)</option>
                    <option value="weekly" ${bill.frequency === 'weekly' ? 'selected' : ''}>Weekly</option>
                    <option value="biweekly" ${bill.frequency === 'biweekly' ? 'selected' : ''}>Every 2 Weeks</option>
                    <option value="every-4-weeks" ${bill.frequency === 'every-4-weeks' ? 'selected' : ''}>Every 4 Weeks</option>
                    <option value="every-2-months" ${bill.frequency === 'every-2-months' ? 'selected' : ''}>Every Other Month</option>
                    <option value="semi-annual" ${bill.frequency === 'semi-annual' ? 'selected' : ''}>Semi-Annual (6 months)</option>
                    <option value="yearly" ${bill.frequency === 'yearly' ? 'selected' : ''}>Yearly</option>
                    <option value="one-time" ${bill.frequency === 'one-time' ? 'selected' : ''}>One Time (single date)</option>
                    <option value="custom" ${bill.frequency === 'custom' ? 'selected' : ''}>Custom (every N days/weeks/months…)</option>
                </select>
            </div>
            <div class="form-group" style="display:flex;gap:20px;align-items:end;padding-bottom:8px;">
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                    <input type="checkbox" id="bill-frozen" ${bill.frozen ? 'checked' : ''}> Frozen
                </label>
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                    <input type="checkbox" id="bill-autopay" ${bill.autoPay ? 'checked' : ''}> Auto Pay
                </label>
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;" title="Bill still shows in list but won't count toward Total Bills (e.g. paid via charge card already tracked as a debt)">
                    <input type="checkbox" id="bill-exclude" ${bill.excludeFromTotal ? 'checked' : ''}> Exclude from Totals
                </label>
            </div>
        </div>
        <div class="form-group">
            <label>Budget override (optional)</label>
            <select class="form-select" id="bill-expense-category">
                <option value=""${!bill.expenseCategory ? ' selected' : ''}>Same as category (default)</option>
                <option value="none"${bill.expenseCategory === 'none' ? ' selected' : ''}>— don't count toward any budget —</option>
                ${renderCategoryOptions(bill.expenseCategory === 'none' ? null : bill.expenseCategory, store)}
            </select>
            <div style="font-size:11px;color:var(--text-muted);margin-top:4px;">
                Budgets count this bill as upcoming until its payment appears in your transactions — then the real payment takes over automatically (no double counting).
            </div>
        </div>
        <div class="form-group">
            <label>Notes</label>
            <input type="text" class="form-input" id="bill-notes" value="${escapeHtml(bill.notes)}">
        </div>
        <div class="modal-actions">
            <button class="btn btn-secondary" id="modal-cancel">Cancel</button>
            <button class="btn btn-primary" id="modal-save">${isEdit ? 'Update' : 'Add'} Bill</button>
        </div>
    `;

    openModal(isEdit ? 'Edit Bill' : 'Add New Bill', formHtml);

    // Setup category picker dropdown (bill category — the Housing/Utilities taxonomy)
    setupCategoryPicker();

    // Searchable category picker for the budget-category field
    mountSearchableCategoryPicker(document.getElementById('bill-expense-category'), store);

    // Show/hide covering checkbox based on owner
    const ownerSelect = document.getElementById('bill-owner');
    const coveringGroup = document.getElementById('bill-covering-group');
    if (ownerSelect && coveringGroup) {
        ownerSelect.addEventListener('change', () => {
            coveringGroup.style.display = ownerSelect.value === 'dependent' ? '' : 'none';
        });
    }

    // Show/hide fields based on frequency
    const freqSelect = document.getElementById('bill-frequency');
    const dueMonthGroup = document.getElementById('bill-duemonth-group');
    const dueMonthLabel = document.getElementById('bill-duemonth-label');
    const dueDayGroup = document.getElementById('bill-due-group');
    const dayOfWeekGroup = document.getElementById('bill-dayofweek-group');
    const anchorGroup = document.getElementById('bill-anchor-group');
    const intervalGroup = document.getElementById('bill-interval-group');
    const anchorLabel = document.getElementById('bill-anchor-label');
    const anchorHint = document.getElementById('bill-anchor-hint');
    freqSelect.addEventListener('change', () => {
        const freq = freqSelect.value;
        const showMonth = freq === 'yearly' || freq === 'semi-annual' || freq === 'every-2-months';
        const showDayOfWeek = freq === 'weekly' || freq === 'biweekly';
        const showAnchor = freq === 'every-4-weeks' || freq === 'one-time' || freq === 'custom';
        const isPaycheckBased = freq === 'per-paycheck' || freq === 'twice-monthly';
        intervalGroup.style.display = freq === 'custom' ? '' : 'none';
        anchorLabel.textContent = freq === 'one-time' ? 'Due Date' : freq === 'custom' ? 'First Due Date' : 'A Date This Bill Is Due';
        anchorHint.textContent = freq === 'one-time' ? 'This bill is due once, on this date.'
            : freq === 'custom' ? 'The schedule repeats from this date.'
            : 'Any known due date — it anchors the 4-week cycle.';
        dueMonthGroup.style.display = showMonth ? '' : 'none';
        dueMonthLabel.textContent = freq === 'semi-annual' ? 'First Due Month (repeats 6 months later)'
            : freq === 'every-2-months' ? 'A Month This Bill Is Due (repeats every 2 months)'
            : 'Due Month';
        dueDayGroup.style.display = (showDayOfWeek || isPaycheckBased || showAnchor) ? 'none' : '';
        dayOfWeekGroup.style.display = showDayOfWeek ? '' : 'none';
        anchorGroup.style.display = showAnchor ? '' : 'none';
    });

    document.getElementById('modal-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-save').addEventListener('click', () => {
        const freq = document.getElementById('bill-frequency').value;
        const isWeeklyType = freq === 'weekly' || freq === 'biweekly';
        const ownerEl = document.getElementById('bill-owner');
        const coveringEl = document.getElementById('bill-covering');
        const owner = ownerEl ? ownerEl.value : 'user';

        const anchorVal = document.getElementById('bill-anchor').value;
        const usesAnchorDate = freq === 'every-4-weeks' || freq === 'one-time' || freq === 'custom';
        // one-time/custom derive their sort/display day from the picked date.
        const anchorDay = anchorVal ? new Date(anchorVal + 'T00:00:00').getDate() : 1;
        const data = {
            name: document.getElementById('bill-name').value.trim(),
            amount: parseFloat(document.getElementById('bill-amount').value) || 0,
            dueDay: isWeeklyType
                ? parseInt(document.getElementById('bill-dayofweek').value) || 1
                : (freq === 'one-time' || freq === 'custom')
                    ? anchorDay
                    : parseInt(document.getElementById('bill-due').value) || 1,
            category: ensureCategoryKey(store, document.getElementById('bill-category').value),
            paymentSource: document.getElementById('bill-source').value,
            frequency: freq,
            dueMonth: (freq === 'yearly' || freq === 'semi-annual' || freq === 'every-2-months') ? parseInt(document.getElementById('bill-duemonth').value) : null,
            anchorDate: usesAnchorDate ? (anchorVal || null) : null,
            interval: freq === 'custom' ? Math.max(1, parseInt(document.getElementById('bill-interval').value) || 1) : null,
            intervalUnit: freq === 'custom' ? document.getElementById('bill-interval-unit').value : null,
            frozen: document.getElementById('bill-frozen').checked,
            autoPay: document.getElementById('bill-autopay').checked,
            excludeFromTotal: document.getElementById('bill-exclude').checked,
            notes: document.getElementById('bill-notes').value.trim(),
            owner: owner,
            userCovering: owner === 'dependent' && coveringEl ? coveringEl.checked : false,
            expenseCategory: document.getElementById('bill-expense-category').value || null
        };

        if (!data.name) { showToast('Please enter a bill name', 'error'); return; }
        if (freq === 'every-4-weeks' && !anchorVal) { showToast('Pick a date this bill is due — it anchors the 4-week cycle', 'error'); return; }
        if (freq === 'one-time' && !anchorVal) { showToast('Pick the date this one-time bill is due', 'error'); return; }
        if (freq === 'custom' && !anchorVal) { showToast('Pick the first due date — the schedule repeats from it', 'error'); return; }

        if (isEdit) {
            store.updateBill(existingBill.id, data);
        } else {
            store.addBill(data);
        }

        closeModal();
        refreshPage();
    });
}

// =============== CASHFLOW VIEW ===============

function renderCashflowView(container, store, allBills, sources, categories, year, month, payDates) {
    const now = new Date();
    const userName = store.getUserName();
    const income = store.getIncome();
    const bills = store.getBills();
    const depEnabled = store.isDependentEnabled();
    const paySchedule = store.getPaySchedule();
    const otherIncome = store.getOtherIncome();
    const combineDepIncome = income.combineDependentIncome !== false;
    const accounts = store.getAccounts();

    // Monthly income calculation
    const monthlyMult = getMonthlyMultiplier(paySchedule.frequency);
    const userPayMonthly = income.user.payAmount * monthlyMult;
    const otherIncomeMonthly = otherIncome.reduce((s, src) => s + getOtherIncomeMonthly(src), 0);
    const depMonthlyPay = depEnabled && combineDepIncome
        ? frequencyToMonthly(income.dependent.payAmount || 0, dependentPayFrequency(income))
        : 0;
    const totalMonthlyIncome = userPayMonthly + otherIncomeMonthly + depMonthlyPay;

    // Find dependent bills the user is covering (now using owner field instead of separate array)
    const depCoveredBills = depEnabled ? bills.filter(b => b.owner === 'dependent' && b.userCovering) : [];
    const depCoverageTotal = depCoveredBills.reduce((sum, b) => sum + b.amount, 0);

    const monthlyOutflow = bills.reduce((sum, b) => {
        if (b.frozen || b.excludeFromTotal) return sum;
        return sum + getBillMonthlyAmount(b, month, store);
    }, 0) + depCoverageTotal;

    // This Month / Quarter / Year toggle (same semantics as the dashboard).
    // Month keeps the existing per-month math; quarter/year aggregate with
    // per-month bill occurrence counting via computePeriodSummary.
    const periodDef = getPeriodDef(cashflowPeriod, now);
    const isMonthPeriod = periodDef.kind === 'month';
    let periodIncome = totalMonthlyIncome;
    let periodOutflow = monthlyOutflow;
    let periodBillCount = bills.filter(b => !b.frozen && !b.excludeFromTotal).length;
    let periodCoverage = depCoverageTotal;
    if (!isMonthPeriod) {
        const ps = computePeriodSummary({
            bills,
            coveredDependentBills: depCoveredBills,
            paySchedule,
            monthlyIncome: totalMonthlyIncome,
        }, periodDef.startYear, periodDef.startMonth, periodDef.monthCount);
        periodIncome = ps.income;
        periodOutflow = ps.outflow;
        periodCoverage = ps.coverageTotal;
    }
    const netCashflow = periodIncome - periodOutflow;
    const savingsRate = periodIncome > 0 ? (netCashflow / periodIncome * 100) : 0;

    // Category breakdown for waterfall (annualized monthly)
    const categoryTotals = {};
    bills.filter(b => !b.frozen && !b.excludeFromTotal).forEach(bill => {
        const cat = bill.category || 'Uncategorized';
        if (!categoryTotals[cat]) categoryTotals[cat] = 0;
        categoryTotals[cat] += getBillAnnualizedMonthly(bill);
    });
    if (depCoverageTotal > 0) {
        categoryTotals['Partner Coverage'] = depCoverageTotal;
    }
    const sortedCategories = Object.entries(categoryTotals).sort((a, b) => b[1] - a[1]);
    const annualizedOutflow = sortedCategories.reduce((s, [, v]) => s + v, 0);
    const waterfallNet = totalMonthlyIncome - annualizedOutflow;

    // 6-month projection
    const projection = [];
    for (let i = 0; i < 6; i++) {
        const projMonth = (month + i) % 12;
        const monthExpenses = bills.reduce((sum, b) => {
            if (b.frozen || b.excludeFromTotal) return sum;
            return sum + getBillMonthlyAmount(b, projMonth, store);
        }, 0) + depCoverageTotal;
        projection.push({
            month: projMonth,
            label: new Date(year, month + i, 1).toLocaleDateString('en-US', { month: 'short' }),
            income: totalMonthlyIncome,
            expenses: monthExpenses,
            net: totalMonthlyIncome - monthExpenses
        });
    }
    const projMax = Math.max(...projection.map(p => Math.max(p.income, p.expenses)));

    // Income sources breakdown
    const incomeSources = [];
    if (userPayMonthly > 0) incomeSources.push({ name: store.getUserName() + "'s Pay", amount: userPayMonthly });
    if (depMonthlyPay > 0) incomeSources.push({ name: store.getDependentName() + "'s Pay", amount: depMonthlyPay });
    otherIncome.forEach(src => {
        const amt = getOtherIncomeMonthly(src);
        if (amt > 0) incomeSources.push({ name: src.name, amount: amt });
    });
    const incomeMax = incomeSources.length > 0 ? Math.max(...incomeSources.map(s => s.amount)) : 0;
    const expenseMax = sortedCategories.length > 0 ? sortedCategories[0][1] : 0;

    // ─── Sankey data: actual transactions for the selected period-to-date ───
    // Falls back to recurring bills if the user has no imported transactions yet.
    // spendingExpenses drops transfers/card payments (they'd double the card's
    // own purchases) and remaps interest charges to the 'interest' category.
    const allExpenses = spendingExpenses((store.getExpenses ? store.getExpenses() : []) || []);
    const today = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const isoOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const periodStart = new Date(periodDef.startYear, periodDef.startMonth, 1);
    const periodEndDate = new Date(periodDef.startYear, periodDef.startMonth + periodDef.monthCount, 0);
    const startIso = isoOf(periodStart);
    const todayIso = isoOf(today);
    const recentExpenses = allExpenses.filter(e =>
        e && e.date && e.date >= startIso && e.date <= todayIso && (e.amount || 0) > 0
    );
    // Income accrued so far in the period — prorated by elapsed days so the
    // savings/shortfall node compares like with like (spending to date vs
    // income to date, not a full period's income).
    const periodDays = Math.round((periodEndDate - periodStart) / 86400000) + 1;
    const elapsedDays = Math.min(periodDays, Math.max(1, Math.round((today - periodStart) / 86400000) + 1));
    const elapsedFraction = elapsedDays / periodDays;

    let sankeyCategories;
    let sankeySource = 'bills';
    if (recentExpenses.length >= 3) {
        const txnTotals = {};
        recentExpenses.forEach(e => {
            const cat = (e.category || 'Uncategorized').replace(/^\w/, c => c.toUpperCase());
            txnTotals[cat] = (txnTotals[cat] || 0) + (e.amount || 0);
        });
        sankeyCategories = Object.entries(txnTotals).sort((a, b) => b[1] - a[1]);
        sankeySource = 'transactions';
    } else {
        sankeyCategories = sortedCategories;
    }
    // Bills fallback stays a plain monthly picture; transaction mode scales
    // each income source to the period elapsed so far.
    const sankeyIncomeSources = sankeySource === 'transactions'
        ? incomeSources.map(s => ({ ...s, amount: s.amount * periodDef.monthCount * elapsedFraction }))
        : incomeSources;
    const sankeyIncome = sankeyIncomeSources.reduce((s, x) => s + x.amount, 0);
    const sankeyOutflow = sankeyCategories.reduce((s, [, v]) => s + v, 0);
    const sankeyNet = sankeyIncome - sankeyOutflow;

    // Pay periods
    const payPeriods = buildPayPeriods(payDates, bills, store, income, year, month, depCoveredBills, otherIncome);
    const startingBalance = accounts.filter(a => a.type === 'checking' || a.type === 'savings').reduce((s, a) => s + a.balance, 0);

    // Waterfall chart max value
    const waterfallMax = Math.max(totalMonthlyIncome, annualizedOutflow);

    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

    const showImportFromBankCf = capabilities().plaid && hasPlaidConnections(store);
    container.innerHTML = `
        <div class="page-header">
            <div>
                <h2>${escapeHtml(userName)}'s Bills</h2>
                <div class="subtitle">${isMonthPeriod ? `${monthNames[month]} ${year}` : periodDef.label} Cashflow</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
                ${showImportFromBankCf ? '<button class="btn btn-secondary" id="import-from-bank-btn" title="Detect recurring bills from your linked bank accounts">Import from bank</button>' : ''}
                <button class="btn btn-primary" id="add-bill-btn">+ Add Bill</button>
            </div>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
            <div class="view-tabs" style="margin-bottom:0;">
                <button class="view-tab" id="view-paycheck">By Paycheck</button>
                <button class="view-tab" id="view-month">By Month</button>
                <button class="view-tab active" id="view-cashflow">Cashflow</button>
            </div>
            <div style="display:flex;gap:8px;" id="cashflow-period-toggle">
                <button class="filter-chip${cashflowPeriod === 'month' ? ' active' : ''}" data-period="month">This Month</button>
                <button class="filter-chip${cashflowPeriod === 'quarter' ? ' active' : ''}" data-period="quarter">Quarter</button>
                <button class="filter-chip${cashflowPeriod === 'year' ? ' active' : ''}" data-period="year">Year</button>
            </div>
        </div>

        <!-- Summary Stat Cards -->
        <div class="card-grid" style="margin-top:16px;">
            <div class="stat-card green">
                <div class="label">${isMonthPeriod ? 'Monthly Income' : `Income &middot; ${periodDef.label}`}</div>
                <div class="value">${formatCurrency(periodIncome)}</div>
                <div class="sub">${isMonthPeriod
                    ? `${formatCurrency(userPayMonthly)} pay${otherIncomeMonthly > 0 ? ` + ${formatCurrency(otherIncomeMonthly)} other` : ''}${depMonthlyPay > 0 ? ` + ${formatCurrency(depMonthlyPay)} dep` : ''}`
                    : `${formatCurrency(totalMonthlyIncome)}/mo &times; ${periodDef.monthCount} months`}</div>
            </div>
            <div class="stat-card red">
                <div class="label">${isMonthPeriod ? 'Monthly Outflow' : `Outflow &middot; ${periodDef.label}`}</div>
                <div class="value">${formatCurrency(periodOutflow)}</div>
                <div class="sub">${periodBillCount} bills${periodCoverage > 0 ? ` + ${formatCurrency(periodCoverage)} dep coverage` : ''}${isMonthPeriod ? '' : ` &middot; per-month bill math`}</div>
            </div>
            <div class="stat-card ${netCashflow >= 0 ? 'green' : 'red'}">
                <div class="label">Net Cashflow${isMonthPeriod ? '' : ` &middot; ${periodDef.label}`}</div>
                <div class="value">${netCashflow >= 0 ? '+' : ''}${formatCurrency(netCashflow)}</div>
                <div class="sub">${periodIncome > 0 ? `${Math.abs(netCashflow / periodIncome * 100).toFixed(1)}% of income` : 'Income minus outflow'}</div>
            </div>
            <div class="stat-card ${savingsRate >= 20 ? 'green' : savingsRate >= 0 ? 'blue' : 'red'}">
                <div class="label">Savings Rate</div>
                <div class="value">${savingsRate.toFixed(1)}%</div>
                <div class="sub">${savingsRate >= 20 ? 'Healthy' : savingsRate >= 10 ? 'Moderate' : savingsRate >= 0 ? 'Low' : 'Negative'}</div>
            </div>
        </div>

        <!-- Cashflow Sankey -->
        <div class="card mb-24">
            <div class="flex-between mb-16">
                <div>
                    <h3>Cashflow Sankey</h3>
                    <p style="font-size:12px;color:var(--text-muted);margin-top:2px;">
                        Interactive view — how income flows through ${sankeySource === 'transactions' ? `your actual spending (${periodDef.noun} so far; income prorated to date; transfers &amp; card payments excluded)` : 'your recurring bills'} to ${sankeyNet >= 0 ? 'savings' : 'shortfall'}
                        ${sankeySource === 'transactions' ? `<span style="display:inline-block;margin-left:6px;padding:1px 6px;background:rgba(99,102,241,0.15);color:#818cf8;border-radius:10px;font-size:10px;font-weight:600;">${recentExpenses.length} transactions</span>` : ''}
                    </p>
                </div>
                <div style="display:flex;align-items:center;gap:12px;font-size:11px;color:var(--text-muted);">
                    <span class="icon-label gap-4"><span style="width:10px;height:10px;background:#10b981;border-radius:2px;display:inline-block;"></span> Income</span>
                    <span class="icon-label gap-4"><span style="width:10px;height:10px;background:#ef4444;border-radius:2px;display:inline-block;"></span> Expenses</span>
                    <span class="icon-label gap-4"><span style="width:10px;height:10px;background:${sankeyNet >= 0 ? '#22c55e' : '#f59e0b'};border-radius:2px;display:inline-block;"></span> ${sankeyNet >= 0 ? 'Savings' : 'Shortfall'}</span>
                </div>
            </div>
            <div id="cashflow-sankey-mount" style="min-height:360px;width:100%;"></div>
        </div>

        <!-- 6-Month Projection -->
        <div class="card mb-24">
            <div class="flex-between mb-16">
                <h3>6-Month Projection</h3>
                <div style="display:flex;align-items:center;gap:16px;font-size:11px;">
                    <span class="icon-label gap-4"><span style="width:10px;height:10px;background:var(--green);border-radius:2px;display:inline-block;"></span> Income</span>
                    <span class="icon-label gap-4"><span style="width:10px;height:10px;background:var(--red);border-radius:2px;display:inline-block;"></span> Expenses</span>
                </div>
            </div>
            ${projMax > 0 ? `
            <div class="timeline-chart">
                ${projection.map(p => {
                    const incH = (p.income / projMax * 100).toFixed(1);
                    const expH = (p.expenses / projMax * 100).toFixed(1);
                    return `
                <div class="timeline-month">
                    <div class="timeline-net" style="color:${p.net >= 0 ? 'var(--green)' : 'var(--red)'};">${p.net >= 0 ? '+' : ''}${formatCurrency(p.net)}</div>
                    <div class="timeline-bar-group">
                        <div class="timeline-bar income" style="height:${incH}%;"></div>
                        <div class="timeline-bar expense" style="height:${expH}%;"></div>
                    </div>
                    <div class="timeline-label">${p.label}</div>
                </div>`;
                }).join('')}
            </div>
            <div style="display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-top:8px;text-align:center;">
                ${projection.map(p => `
                <div style="font-size:10px;">
                    <div style="color:var(--text-muted);">Exp: ${formatCurrency(p.expenses)}</div>
                </div>`).join('')}
            </div>
            ` : '<div style="font-size:13px;color:var(--text-muted);padding:24px;text-align:center;">No data to project</div>'}
        </div>

        <!-- Income vs Expenses Breakdown -->
        <div class="card mb-24">
            <h3 class="mb-16">Income vs. Expenses Breakdown</h3>
            <div class="breakdown-grid">
                <div>
                    <div style="font-size:13px;font-weight:700;color:var(--green);margin-bottom:12px;">Income Sources</div>
                    ${incomeSources.length > 0 ? incomeSources.map(src => {
                        const pct = totalMonthlyIncome > 0 ? (src.amount / totalMonthlyIncome * 100) : 0;
                        const barPct = incomeMax > 0 ? (src.amount / incomeMax * 100) : 0;
                        return `
                    <div class="breakdown-item">
                        <div class="flex-between" style="margin-bottom:4px;">
                            <span style="font-size:13px;font-weight:500;">${escapeHtml(src.name)}</span>
                            <span style="font-size:13px;font-weight:700;">${formatCurrency(src.amount)} <span style="font-size:11px;color:var(--text-muted);font-weight:400;">(${pct.toFixed(1)}%)</span></span>
                        </div>
                        <div class="breakdown-bar"><div class="breakdown-bar-fill green" style="width:${barPct.toFixed(1)}%;"></div></div>
                    </div>`;
                    }).join('') : '<div style="font-size:13px;color:var(--text-muted);">No income configured</div>'}
                    <div style="border-top:1px solid var(--border);margin-top:12px;padding-top:8px;">
                        <div class="flex-between" style="font-size:13px;font-weight:700;">
                            <span>Total Income</span>
                            <span class="text-green">${formatCurrency(totalMonthlyIncome)}</span>
                        </div>
                    </div>
                </div>
                <div>
                    <div style="font-size:13px;font-weight:700;color:var(--red);margin-bottom:12px;">Expense Categories</div>
                    ${sortedCategories.length > 0 ? sortedCategories.map(([cat, amount]) => {
                        const pct = totalMonthlyIncome > 0 ? (amount / totalMonthlyIncome * 100) : 0;
                        const barPct = expenseMax > 0 ? (amount / expenseMax * 100) : 0;
                        return `
                    <div class="breakdown-item">
                        <div class="flex-between" style="margin-bottom:4px;">
                            <span style="font-size:13px;font-weight:500;">${escapeHtml(cat)}</span>
                            <span style="font-size:13px;font-weight:700;">${formatCurrency(amount)} <span style="font-size:11px;color:var(--text-muted);font-weight:400;">(${pct.toFixed(1)}%)</span></span>
                        </div>
                        <div class="breakdown-bar"><div class="breakdown-bar-fill red" style="width:${barPct.toFixed(1)}%;"></div></div>
                    </div>`;
                    }).join('') : '<div style="font-size:13px;color:var(--text-muted);">No bills configured</div>'}
                    <div style="border-top:1px solid var(--border);margin-top:12px;padding-top:8px;">
                        <div class="flex-between" style="font-size:13px;font-weight:700;">
                            <span>Total Expenses</span>
                            <span class="text-red">${formatCurrency(annualizedOutflow)}</span>
                        </div>
                    </div>
                </div>
            </div>
        </div>

        <!-- Pay Period Cashflow Detail -->
        ${payPeriods.length > 0 ? (() => {
            let currentIdx = payPeriods.findIndex(p => p.isCurrent);
            if (currentIdx === -1) currentIdx = 0;
            const startIdx = Math.max(0, Math.min(currentIdx + cfPeriodOffset, payPeriods.length - 1));
            const visiblePeriods = payPeriods.slice(startIdx, startIdx + 3);
            const canGoPrev = startIdx > 0;
            const canGoNext = startIdx + 3 < payPeriods.length;
            const showingCurrent = cfPeriodOffset === 0;

            // Running balance
            let runningBalance = startingBalance;
            for (let i = 0; i < startIdx; i++) {
                runningBalance += payPeriods[i].available;
            }

            return `
        <div class="card mb-24">
            <div class="flex-between mb-16">
                <div>
                    <h3>Pay Period Cashflow</h3>
                    <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">Starting balance: ${formatCurrency(startingBalance)} (checking + savings)</div>
                </div>
                <div class="flex-align-center gap-8">
                    <button class="btn-icon" id="cf-period-prev" ${!canGoPrev ? 'disabled style="opacity:0.3;cursor:default;"' : ''}>
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
                    </button>
                    ${!showingCurrent ? '<button class="btn btn-secondary btn-sm" id="cf-period-today" style="font-size:11px;padding:2px 8px;">Current</button>' : ''}
                    <button class="btn-icon" id="cf-period-next" ${!canGoNext ? 'disabled style="opacity:0.3;cursor:default;"' : ''}>
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
                    </button>
                </div>
            </div>
            <div style="display:flex;flex-direction:column;gap:12px;">
                ${visiblePeriods.map(period => {
                    const periodStart = runningBalance;
                    const periodEnd = runningBalance + period.available;
                    runningBalance = periodEnd;
                    const progressPct = periodStart > 0 ? Math.max(0, Math.min(100, (periodEnd / periodStart) * 100)) : 50;
                    const isCurrent = period.isCurrent;
                    const borderStyle = isCurrent ? 'border-color:var(--accent);background:var(--accent-bg);' : '';
                    return `
                    <div class="card" style="padding:16px;${borderStyle}">
                        <div class="flex-between mb-16">
                            <div>
                                <div style="font-size:14px;font-weight:700;">
                                    ${isCurrent ? '<span style="display:inline-block;width:8px;height:8px;background:var(--accent);border-radius:50%;margin-right:6px;"></span>' : ''}
                                    ${period.label}
                                </div>
                                <div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">
                                    ${period.startLabel} &rarr; ${period.endLabel}
                                </div>
                            </div>
                            <div style="text-align:right;">
                                <div style="font-size:12px;color:var(--text-secondary);">${formatCurrency(periodStart)} &rarr;</div>
                                <div style="font-size:20px;font-weight:700;color:${periodEnd >= 0 ? 'var(--green)' : 'var(--red)'};">${formatCurrency(periodEnd)}</div>
                            </div>
                        </div>
                        <div style="background:var(--bg-input);border-radius:8px;height:8px;overflow:hidden;margin-bottom:12px;">
                            <div style="height:100%;width:${progressPct}%;background:${periodEnd >= periodStart ? 'var(--green)' : 'var(--red)'};border-radius:8px;"></div>
                        </div>
                        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;text-align:center;">
                            <div style="background:var(--bg-secondary);padding:8px;border-radius:var(--radius-sm);">
                                <div style="font-size:10px;color:var(--text-muted);margin-bottom:2px;">Income</div>
                                <div style="font-size:14px;font-weight:700;color:var(--green);">${formatCurrency(income.user.payAmount + period.otherIncomeTotal)}</div>
                            </div>
                            <div style="background:var(--bg-secondary);padding:8px;border-radius:var(--radius-sm);">
                                <div style="font-size:10px;color:var(--text-muted);margin-bottom:2px;">Bills</div>
                                <div style="font-size:14px;font-weight:700;color:var(--red);">${formatCurrency(period.billsTotal)}</div>
                            </div>
                            <div style="background:var(--bg-secondary);padding:8px;border-radius:var(--radius-sm);">
                                <div style="font-size:10px;color:var(--text-muted);margin-bottom:2px;">Net</div>
                                <div style="font-size:14px;font-weight:700;color:${period.available >= 0 ? 'var(--green)' : 'var(--red)'};">${period.available >= 0 ? '+' : ''}${formatCurrency(period.available)}</div>
                            </div>
                        </div>
                        ${period.bills.length > 0 ? `
                        <div style="border-top:1px solid var(--border);padding-top:8px;margin-top:12px;">
                            ${period.bills.map(bill => {
                                const isExcluded = bill.excludeFromTotal;
                                const isVirtual = bill._virtual;
                                return `
                                <div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0;font-size:12px;${isVirtual ? 'color:var(--purple);' : ''}${isExcluded ? 'opacity:0.45;' : ''}">
                                    <span>${escapeHtml(bill.name)} <span class="text-muted">(${bill.dueDay}${getOrdinal(bill.dueDay)})</span>${isExcluded ? ' <span style="font-size:9px;color:var(--yellow);">EXCL</span>' : ''}</span>
                                    <span class="font-bold">${formatCurrency(bill.amount)}</span>
                                </div>`;
                            }).join('')}
                        </div>` : ''}
                    </div>`;
                }).join('')}
            </div>
        </div>`;
        })() : `
        <div class="card mb-24" style="border-color:var(--yellow);">
            <div class="flex-between">
                <div>
                    <h3 class="text-yellow">Set Up Pay Dates</h3>
                    <p style="font-size:13px;color:var(--text-secondary);margin-top:4px;">
                        Go to <strong>Settings</strong> and add your pay dates to see pay period cashflow details.
                    </p>
                </div>
            </div>
        </div>`}
    `;

    // Render the Sankey diagram (requires DOM insertion, so run after innerHTML)
    const sankeyMount = container.querySelector('#cashflow-sankey-mount');
    if (sankeyMount) {
        const renderSankey = () => renderCashflowSankey(sankeyMount, {
            incomeSources: sankeyIncomeSources,
            expenseCategories: sankeyCategories,
            netCashflow: sankeyNet,
        });
        // Defer to next frame so the container has measurable layout width.
        // Without this, clientWidth can be 0 in some layouts and the SVG renders blank.
        requestAnimationFrame(() => {
            if (document.body.contains(sankeyMount)) renderSankey();
        });
        // Re-render on resize (debounced) so the SVG adapts to container width
        if (window._cashflowSankeyResize) {
            window.removeEventListener('resize', window._cashflowSankeyResize);
        }
        let resizeTimer = null;
        window._cashflowSankeyResize = () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                if (document.body.contains(sankeyMount)) renderSankey();
            }, 150);
        };
        window.addEventListener('resize', window._cashflowSankeyResize);
    }

    // Event handlers
    container.querySelector('#view-paycheck').addEventListener('click', () => {
        billsViewMode = 'paycheck';
        renderBills(container, store);
    });
    container.querySelector('#view-month').addEventListener('click', () => {
        billsViewMode = 'month';
        renderBills(container, store);
    });
    container.querySelector('#view-cashflow').addEventListener('click', () => {
        billsViewMode = 'cashflow';
        cfPeriodOffset = 0;
        renderBills(container, store);
    });

    // Add bill button
    container.querySelector('#add-bill-btn').addEventListener('click', () => {
        showBillForm(store, sources, categories);
    });

    // Import from bank (Plaid recurring detection) — cashflow view
    const importBtnCf = container.querySelector('#import-from-bank-btn');
    if (importBtnCf) {
        importBtnCf.addEventListener('click', () => {
            const depEn = store.isDependentEnabled();
            const uName = store.getUserName();
            const dName = store.getDependentName();
            showRecurringImportModal(store, sources, categories, depEn, uName, dName);
        });
    }

    // Period navigation
    // This Month / Quarter / Year toggle
    container.querySelectorAll('#cashflow-period-toggle .filter-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            if (chip.dataset.period === cashflowPeriod) return;
            cashflowPeriod = chip.dataset.period;
            renderCashflowView(container, store, allBills, sources, categories, year, month, payDates);
        });
    });

    const prevBtn = container.querySelector('#cf-period-prev');
    const nextBtn = container.querySelector('#cf-period-next');
    const todayBtn = container.querySelector('#cf-period-today');

    if (prevBtn) {
        prevBtn.addEventListener('click', () => {
            cfPeriodOffset--;
            renderCashflowView(container, store, allBills, sources, categories, year, month, payDates);
        });
    }
    if (nextBtn) {
        nextBtn.addEventListener('click', () => {
            cfPeriodOffset++;
            renderCashflowView(container, store, allBills, sources, categories, year, month, payDates);
        });
    }
    if (todayBtn) {
        todayBtn.addEventListener('click', () => {
            cfPeriodOffset = 0;
            renderCashflowView(container, store, allBills, sources, categories, year, month, payDates);
        });
    }
}

// Helper: other income source to monthly amount
const getOtherIncomeMonthly = (src) => frequencyToMonthly(src?.amount, src?.frequency);

// Helper: count occurrences of a day-of-week in a given month
function countDayOfWeekInMonth(targetDay, yr, mo) {
    const lastOfMonth = new Date(yr, mo + 1, 0);
    let count = 0;
    let d = new Date(yr, mo, 1);
    while (d.getDay() !== targetDay) d = addDays(d, 1);
    while (d <= lastOfMonth) { count++; d = addDays(d, 7); }
    return count;
}

// Helper: bill amount for a specific month (respects frequency using occurrence counting)
function getBillMonthlyAmount(bill, targetMonth, store) {
    if (bill.frozen || bill.excludeFromTotal) return 0;
    const yr = new Date().getFullYear();
    if (bill.frequency === 'per-paycheck') {
        // Count actual pay dates in the month
        const payDates = store ? store.getPayDates() : [];
        const count = payDates.filter(d => d.getFullYear() === yr && d.getMonth() === targetMonth).length;
        return bill.amount * (count || 2);
    }
    if (bill.frequency === 'twice-monthly') {
        return bill.amount * 2;
    }
    if (bill.frequency === 'weekly') {
        const targetDay = (bill.dueDay || 0) % 7;
        return bill.amount * countDayOfWeekInMonth(targetDay, yr, targetMonth);
    }
    if (bill.frequency === 'biweekly') {
        const targetDay = (bill.dueDay || 0) % 7;
        return bill.amount * Math.ceil(countDayOfWeekInMonth(targetDay, yr, targetMonth) / 2);
    }
    if (bill.frequency === 'every-4-weeks') {
        // Count actual 28-day-cycle occurrences that land in the month
        const yr2 = new Date().getFullYear();
        const monthStart = new Date(yr2, targetMonth, 1);
        const monthEnd = new Date(yr2, targetMonth + 1, 0);
        const occ = expandBillOccurrences(bill, monthStart, monthEnd, []) || [];
        return bill.amount * occ.length;
    }
    if (bill.frequency === 'every-2-months') {
        const anchor = bill.dueMonth != null ? bill.dueMonth : 0;
        return ((targetMonth - anchor) % 2 + 2) % 2 === 0 ? bill.amount : 0;
    }
    if (bill.frequency === 'one-time' || bill.frequency === 'custom') {
        // Count actual dated occurrences in the target month (0 for a
        // one-time bill outside its month).
        const monthStart = new Date(yr, targetMonth, 1);
        const monthEnd = new Date(yr, targetMonth + 1, 0, 23, 59, 59);
        const occ = expandBillOccurrences(bill, monthStart, monthEnd, []) || [];
        return bill.amount * occ.length;
    }
    if (bill.frequency === 'yearly') {
        return bill.dueMonth === targetMonth ? bill.amount : 0;
    }
    if (bill.frequency === 'semi-annual') {
        const secondMonth = (bill.dueMonth + 6) % 12;
        return (bill.dueMonth === targetMonth || secondMonth === targetMonth) ? bill.amount : 0;
    }
    return bill.amount;
}

// Helper: annualized monthly amount for waterfall (delegates to service)
const getBillAnnualizedMonthly = calculateBillMonthlyAmount;

// ─── Recurring Import (Plaid) ────────────────────────────────────────────

/**
 * Map Plaid's personal_finance_category primary enum to a PennyHelm category.
 * Primary values: INCOME, TRANSFER_IN, TRANSFER_OUT, LOAN_PAYMENTS, BANK_FEES,
 * ENTERTAINMENT, FOOD_AND_DRINK, GENERAL_MERCHANDISE, HOME_IMPROVEMENT, MEDICAL,
 * PERSONAL_CARE, GENERAL_SERVICES, GOVERNMENT_AND_NON_PROFIT, TRANSPORTATION,
 * TRAVEL, RENT_AND_UTILITIES.
 */
/**
 * "Already tracked" guard for the bank importer. A Plaid recurring stream such
 * as "Chase Credit Crd Autopay" is the SAME obligation as the payment bill the
 * debt sync already maintains for that card; importing it would list the card
 * twice. Returns the linked card bill that already covers the stream, or null.
 *
 * Only card/loan-payment streams are considered. The issuer is matched by word
 * overlap between the stream's merchant/description and the linked debt's
 * institution, name, account name or bill name; a bill whose amount equals the
 * stream's amount wins over a looser issuer-only match.
 */
const _TRACK_STOP = new Set(['card', 'credit', 'payment', 'payments', 'autopay', 'auto', 'online', 'epay', 'bank', 'pymt', 'crd', 'with', 'from', 'transfer']);
function _trackWords(s) {
    return (s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
        .filter(w => w.length >= 4 && !_TRACK_STOP.has(w));
}
export function findTrackedCardBill(stream, store) {
    const detailed = (stream.personalFinanceCategoryDetailed || '').toUpperCase();
    const primary = (stream.personalFinanceCategory || '').toUpperCase();
    if (!detailed.includes('CREDIT_CARD_PAYMENT') && primary !== 'LOAN_PAYMENTS') return null;

    const streamWords = new Set(_trackWords(`${stream.merchantName || ''} ${stream.description || ''}`));
    if (!streamWords.size) return null;

    const bills = store.getBills();
    const debts = store.getDebts();
    const accounts = store.getAccounts();
    const amt = Number(stream.averageAmount) || 0;
    const lastAmt = Number(stream.lastAmount) || 0;

    let issuerMatch = null;
    for (const bill of bills) {
        if (!bill.linkedDebtId) continue;
        const debt = debts.find(d => d.id === bill.linkedDebtId);
        if (!debt) continue;
        const acct = debt.linkedAccountId ? accounts.find(a => a.id === debt.linkedAccountId) : null;
        const haystack = _trackWords([debt.plaidInstitution, acct?.plaidInstitution, debt.name, acct?.name, bill.name].join(' '));
        if (!haystack.some(w => streamWords.has(w))) continue;
        const billAmt = Number(bill.amount) || 0;
        if (billAmt > 0 && (Math.abs(billAmt - amt) < 1 || Math.abs(billAmt - lastAmt) < 1)) return bill;
        if (!issuerMatch) issuerMatch = bill;
    }
    return issuerMatch;
}

function mapPlaidCategoryToPennyHelm(primary, detailed) {
    const p = (primary || '').toUpperCase();
    const d = (detailed || '').toUpperCase();

    if (d.includes('RENT')) return 'Rent';
    if (d.includes('MORTGAGE')) return 'Mortgage';
    if (d.includes('INTERNET_AND_CABLE') || d.includes('INTERNET')) return 'Internet';
    if (d.includes('TELEPHONE') || d.includes('PHONE')) return 'Phone';
    if (d.includes('GAS_AND_ELECTRICITY') || d.includes('ELECTRIC')) return 'Electric';
    if (d.includes('WATER')) return 'Water';
    if (d.includes('SEWAGE_AND_WASTE_MANAGEMENT') || d.includes('TRASH')) return 'Trash';
    if (d.includes('INSURANCE')) return 'Insurance';
    if (d.includes('SUBSCRIPTION')) return 'Subscription';
    if (d.includes('STREAM') || d.includes('VIDEO_AND_AUDIO')) return 'Streaming';
    if (d.includes('GYMS_AND_FITNESS')) return 'Subscription';
    if (d.includes('CREDIT_CARD_PAYMENT')) return 'Credit Card';
    if (d.includes('STUDENT_LOAN')) return 'Student Loan';
    if (d.includes('CAR_PAYMENT') || d.includes('AUTO_PAYMENT')) return 'Auto Loan';
    if (d.includes('GROCERIES')) return 'Groceries';

    switch (p) {
        case 'RENT_AND_UTILITIES': return 'Utilities';
        case 'LOAN_PAYMENTS': return 'Loan';
        case 'ENTERTAINMENT': return 'Entertainment';
        case 'FOOD_AND_DRINK': return 'Dining Out';
        case 'MEDICAL': return 'Medical';
        case 'TRANSPORTATION': return 'Car';
        case 'TRAVEL': return 'Travel';
        case 'PERSONAL_CARE': return 'Personal Care';
        case 'GENERAL_MERCHANDISE': return 'Shopping';
        case 'HOME_IMPROVEMENT': return 'Home Maintenance';
        case 'BANK_FEES': return 'Fees';
        case 'GOVERNMENT_AND_NON_PROFIT': return 'Taxes';
        default: return 'Other';
    }
}

function formatPlaidFrequencyLabel(f) {
    switch ((f || '').toUpperCase()) {
        case 'WEEKLY': return 'Weekly';
        case 'BIWEEKLY': return 'Every 2 weeks';
        case 'SEMI_MONTHLY': return 'Twice a month';
        case 'MONTHLY': return 'Monthly';
        case 'ANNUALLY': return 'Annually';
        default: return 'Unknown';
    }
}

function showRecurringImportModal(store, sources, categories, depEnabled, userName, depName) {
    openModal('Import from bank', `
        <div id="recurring-import-body">
            <div style="display:flex;flex-direction:column;align-items:center;gap:12px;padding:40px 0;">
                <div class="spinner" style="width:32px;height:32px;border:3px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:spin 1s linear infinite;"></div>
                <div style="color:var(--text-secondary);font-size:13px;">Detecting recurring bills from your linked banks…</div>
                <div style="color:var(--text-muted);font-size:11px;">This may take a few seconds.</div>
            </div>
        </div>
        <style>@keyframes spin { to { transform: rotate(360deg); } }</style>
    `);

    fetchRecurringTransactions(store).then(({ outflows, errors }) => {
        const body = document.getElementById('recurring-import-body');
        if (!body) return; // modal closed

        // Dedupe: drop any stream that already has a bill with matching plaidStreamId
        const existingBills = store.getBills();
        const existingStreamIds = new Set(
            existingBills.map(b => b.plaidStreamId).filter(Boolean)
        );

        // Only keep active outflows we haven't already imported
        const candidates = (outflows || [])
            .filter(s => s.isActive !== false)
            .filter(s => !existingStreamIds.has(s.streamId))
            .filter(s => s.averageAmount > 0)
            .sort((a, b) => b.averageAmount - a.averageAmount);

        // Show a banner for each distinct error code
        const errorBanners = [];
        if (errors && errors.length) {
            const seen = new Set();
            for (const err of errors) {
                const key = err.code || err.message;
                if (seen.has(key)) continue;
                seen.add(key);
                let msg = err.message || 'Unknown error.';
                if (err.code === 'resource-exhausted') {
                    msg = 'Plaid quota exhausted. Apply for full Production access to restore recurring detection.';
                } else if (err.code === 'failed-precondition') {
                    msg = 'One or more banks need re-authentication. Reconnect from the Accounts page.';
                } else if (err.code === 'unavailable') {
                    msg = 'Recurring detection is still warming up — try again in a minute.';
                }
                errorBanners.push(`<div style="background:var(--card);border:1px solid var(--red);color:var(--red);padding:10px 12px;border-radius:6px;font-size:12px;margin-bottom:12px;">${escapeHtml(msg)}</div>`);
            }
        }

        if (candidates.length === 0) {
            const skippedCount = (outflows || []).length - candidates.length;
            body.innerHTML = `
                ${errorBanners.join('')}
                <div style="padding:24px;text-align:center;color:var(--text-secondary);">
                    ${(outflows || []).length === 0
                        ? 'No recurring bills detected yet. Plaid needs a few transactions of history before it can find repeating charges.'
                        : `All ${skippedCount} detected bill${skippedCount === 1 ? '' : 's'} ${skippedCount === 1 ? 'is' : 'are'} already imported or inactive.`}
                </div>
                <div style="display:flex;justify-content:flex-end;margin-top:16px;">
                    <button class="btn btn-secondary" id="recurring-close-btn">Close</button>
                </div>
            `;
            document.getElementById('recurring-close-btn').addEventListener('click', closeModal);
            return;
        }

        // Build checkbox list
        const firstSource = sources && sources.length ? sources[0] : '';
        const rows = candidates.map((s, idx) => {
            const category = mapPlaidCategoryToPennyHelm(s.personalFinanceCategory, s.personalFinanceCategoryDetailed);
            const nextDate = s.predictedNextDate
                ? new Date(s.predictedNextDate + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
                : '—';
            // A card-payment stream that a linked debt bill already covers is
            // pre-unchecked so the card doesn't land in Bills twice.
            const tracked = findTrackedCardBill(s, store);
            const trackedNote = tracked
                ? `<div style="font-size:11px;color:var(--amber, #b7791f);margin-top:2px;">Already tracked as &ldquo;${escapeHtml(tracked.name)}&rdquo; &mdash; importing would list this card twice</div>`
                : '';
            return `
                <label style="display:grid;grid-template-columns:auto 1fr auto;gap:12px;align-items:center;padding:10px 12px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px;cursor:pointer;" data-stream-idx="${idx}">
                    <input type="checkbox" class="recurring-stream-check" data-idx="${idx}" ${tracked ? '' : 'checked'} style="width:16px;height:16px;">
                    <div>
                        <div style="font-weight:600;">${escapeHtml(s.merchantName)}</div>
                        <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">
                            ${formatPlaidFrequencyLabel(s.frequency)} &middot; next ${nextDate} &middot; ${escapeHtml(category)}
                        </div>
                        ${trackedNote}
                    </div>
                    <div style="text-align:right;font-weight:600;">${formatCurrency(s.averageAmount)}</div>
                </label>
            `;
        }).join('');

        const ownerSelect = depEnabled ? `
            <div style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-secondary);">
                <label>Assign to:</label>
                <select id="recurring-owner" class="form-select" style="font-size:12px;padding:4px 8px;">
                    <option value="user">${escapeHtml(userName)}</option>
                    <option value="dependent">${escapeHtml(depName)}</option>
                </select>
            </div>
        ` : '';

        const sourceSelect = sources && sources.length > 1 ? `
            <div style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-secondary);">
                <label>Payment source:</label>
                <select id="recurring-source" class="form-select" style="font-size:12px;padding:4px 8px;">
                    ${sources.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
                </select>
            </div>
        ` : '';

        body.innerHTML = `
            ${errorBanners.join('')}
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:12px;flex-wrap:wrap;">
                <div style="font-size:13px;color:var(--text-secondary);">
                    Found <strong>${candidates.length}</strong> new recurring ${candidates.length === 1 ? 'bill' : 'bills'}. Uncheck any you want to skip.
                </div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                    ${ownerSelect}
                    ${sourceSelect}
                </div>
            </div>
            <div style="max-height:50vh;overflow-y:auto;">${rows}</div>
            <div style="display:flex;justify-content:space-between;margin-top:16px;gap:8px;flex-wrap:wrap;">
                <div style="display:flex;gap:8px;">
                    <button class="btn btn-secondary btn-sm" id="recurring-select-all">Select all</button>
                    <button class="btn btn-secondary btn-sm" id="recurring-select-none">Select none</button>
                </div>
                <div style="display:flex;gap:8px;">
                    <button class="btn btn-secondary" id="recurring-cancel-btn">Cancel</button>
                    <button class="btn btn-primary" id="recurring-import-btn">Import <span id="recurring-import-count">${candidates.length}</span></button>
                </div>
            </div>
        `;

        const updateCount = () => {
            const checked = body.querySelectorAll('.recurring-stream-check:checked').length;
            const countEl = document.getElementById('recurring-import-count');
            if (countEl) countEl.textContent = checked;
            const importBtn = document.getElementById('recurring-import-btn');
            if (importBtn) importBtn.disabled = checked === 0;
        };

        body.querySelectorAll('.recurring-stream-check').forEach(cb => {
            cb.addEventListener('change', updateCount);
        });
        document.getElementById('recurring-select-all').addEventListener('click', () => {
            body.querySelectorAll('.recurring-stream-check').forEach(cb => { cb.checked = true; });
            updateCount();
        });
        document.getElementById('recurring-select-none').addEventListener('click', () => {
            body.querySelectorAll('.recurring-stream-check').forEach(cb => { cb.checked = false; });
            updateCount();
        });
        document.getElementById('recurring-cancel-btn').addEventListener('click', closeModal);

        document.getElementById('recurring-import-btn').addEventListener('click', () => {
            const owner = depEnabled ? (document.getElementById('recurring-owner').value || 'user') : 'user';
            const chosenSource = document.getElementById('recurring-source')?.value || firstSource;

            const checkedIdxs = [...body.querySelectorAll('.recurring-stream-check:checked')]
                .map(cb => parseInt(cb.dataset.idx, 10));

            let imported = 0;
            for (const idx of checkedIdxs) {
                const s = candidates[idx];
                if (!s) continue;
                const category = mapPlaidCategoryToPennyHelm(s.personalFinanceCategory, s.personalFinanceCategoryDetailed);
                const bill = {
                    name: s.merchantName,
                    amount: Number(s.averageAmount) || 0,
                    category,
                    dueDay: extractDueDay(s),
                    dueMonth: null,
                    frequency: mapRecurringFrequency(s.frequency),
                    paymentSource: chosenSource,
                    frozen: false,
                    autoPay: false,
                    excludeFromTotal: false,
                    notes: 'Imported from bank',
                    owner,
                    userCovering: false,
                    // Dedup key so future re-imports skip this stream
                    plaidStreamId: s.streamId,
                };
                store.addBill(bill);
                imported++;
            }

            closeModal();
            refreshPage();
            // Gentle confirmation toast after the modal closes and page refreshes
            setTimeout(() => {
                showToast(`Imported ${imported} bill${imported === 1 ? '' : 's'} from your bank.`, 'success');
            }, 50);
        });
    }).catch(err => {
        const body = document.getElementById('recurring-import-body');
        if (!body) return;
        console.error('Recurring import failed:', err);
        body.innerHTML = `
            <div style="padding:24px;text-align:center;color:var(--red);">
                Failed to detect recurring bills: ${escapeHtml(err.message || 'Unknown error')}
            </div>
            <div style="display:flex;justify-content:flex-end;margin-top:16px;">
                <button class="btn btn-secondary" id="recurring-close-btn">Close</button>
            </div>
        `;
        document.getElementById('recurring-close-btn').addEventListener('click', closeModal);
    });
}
