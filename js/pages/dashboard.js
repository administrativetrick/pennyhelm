import { formatCurrency, getUpcomingBills, escapeHtml, getScoreRating, formatDate, getOrdinal } from '../utils.js';
import { openModal, closeModal, refreshPage, navigate } from '../app.js';
import {
    calculateFinancialHealthScore,
    calculateMonthlyIncome,
    expandBillOccurrences,
    buildPayPeriods,
    resolveInvestmentHaircut,
    getMonthlyMultiplier,
    frequencyToMonthly,
    calculateBillMonthlyAmount,
    sumDebtMinimums,
    addDays,
    getOverdueCarryForwards,
    billTotalForMonth,
    computePeriodSummary,
    getPeriodDef,
    spendingExpenses,
    monthlyBillCommitment,
    monthlySpendingSeries,
    HOUSING_BILL_CATEGORIES,
    DEBT_BILL_CATEGORIES,
} from '../services/financial-service.js';
import { detectRecurringTransactions, buildBillSuggestion } from '../services/recurring-service.js';
import { EXPENSE_CATEGORIES, getAllExpenseCategories } from '../expense-categories.js';
import { showToast, confirmModal } from '../services/modal-manager.js';
import { GOAL_CATEGORIES, getGoalCategoryInfo } from '../services/goal-categories.js';
import { generateCsvExport, generatePdfReport } from '../services/report-export.js';

const DASHBOARD_WIDGETS = [
    { id: 'cashflow-hero',     label: 'Cashflow Summary',        icon: '💸' },
    { id: 'stats-grid',        label: 'Financial Summary',       icon: '📊' },
    { id: 'net-worth-trend',   label: 'Net Worth Trend',         icon: '📈' },
    { id: 'bills-trend',       label: 'Bills & Spending Trend',  icon: '📉' },
    { id: 'health-score',      label: 'Financial Health Score',  icon: '🏥' },
    { id: 'pay-periods',       label: 'Pay Period Breakdown',    icon: '📅' },
    { id: 'monthly-progress',  label: 'Monthly Progress',        icon: '📈' },
    { id: 'upcoming-bills',    label: 'Upcoming Bills',          icon: '🔔' },
    { id: 'spending-category', label: 'Spending by Category',    icon: '🏷️' },
    { id: 'payment-sources',   label: 'Bills by Payment Source', icon: '💳' },
    { id: 'savings-goals',     label: 'Savings Goals',           icon: '🎯' },
    { id: 'budget-health',     label: 'Budget Health',           icon: '📊' },
    { id: 'smart-insights',    label: 'Smart Insights',          icon: '💡' },
];

let periodOffset = 0; // 0 = starts at current period
let dashboardEditMode = false;
let activeDashboardTab = 'overview';
let dashboardPeriod = 'month'; // 'month' | 'quarter' | 'year'

// getPeriodDef (the This Month / Quarter / Year resolver) now lives in
// financial-service and is shared with the bills Cashflow view.

// ─────────────────────────────────────────────
// WIDGET BUILDER FUNCTIONS
// ─────────────────────────────────────────────

function buildCashflowHeroHtml(ctx) {
    // Period-aware: the This Month / Quarter / Year toggle swaps in the
    // aggregate (per-month bill math summed across the period).
    var income = ctx.periodSummary.income;
    var outflow = ctx.periodSummary.outflow;
    var remaining = ctx.periodSummary.remaining;
    var positive = remaining >= 0;
    var monthLabel = ctx.periodDef.label;
    var periodNoun = ctx.periodDef.noun;
    var pctStr = (income > 0 ? (outflow / income * 100) : 0).toFixed(1) + '%';

    // Plain-English summary of where the period stands.
    var narrative;
    if (income <= 0) {
        narrative = 'Add your income in <strong>Settings</strong> to see how your bills stack up against what you earn.';
    } else if (positive) {
        narrative = 'Bills are <strong style="color:var(--green);">' + pctStr + '</strong> of income ' + periodNoun + ' — you have <strong>' + formatCurrency(remaining) + '</strong> left to spend.';
    } else {
        narrative = 'Bills are running <strong style="color:var(--red);">' + pctStr + '</strong> of income ' + periodNoun + ' — you\'re <strong style="color:var(--red);">' + formatCurrency(Math.abs(remaining)) + '</strong> over.';
    }

    // Income vs. outflow bars, both scaled to whichever is larger.
    var maxVal = Math.max(income, outflow, 1);
    var incomeW = income / maxVal * 100;
    var overIncome = outflow > income;
    var billsBaseW = (overIncome ? income : outflow) / maxVal * 100;
    var billsOverW = overIncome ? (outflow - income) / maxVal * 100 : 0;

    var accentBar = positive
        ? 'linear-gradient(90deg, var(--accent), var(--blue))'
        : 'linear-gradient(90deg, var(--red), var(--yellow))';

    var html = '<div class="card cashflow-hero">';
    html += '<div class="cashflow-hero-bar" style="background:' + accentBar + ';"></div>';
    html += '<div class="cashflow-hero-top">';
    html += '<div>';
    html += '<div class="cashflow-hero-eyebrow">Left to spend &middot; ' + monthLabel + '</div>';
    html += '<div class="cashflow-hero-value" style="color:' + (positive ? 'var(--green)' : 'var(--red)') + ';">' + formatCurrency(remaining) + '</div>';
    html += '<div class="cashflow-hero-note">' + narrative + '</div>';
    html += '</div>';
    if (ctx.depEnabled && ctx.periodSummary.coverageTotal > 0) {
        html += '<div class="cashflow-hero-aside">';
        html += '<div class="cashflow-hero-aside-label">Covering ' + escapeHtml(ctx.depName) + '</div>';
        html += '<div class="cashflow-hero-aside-value">' + formatCurrency(ctx.periodSummary.coverageTotal) + '</div>';
        html += '<div class="cashflow-hero-aside-sub">' + ctx.depCoveredBills.length + ' of ' + ctx.dependentBills.length + ' bills</div>';
        html += '</div>';
    }
    html += '</div>';

    html += '<div class="cashflow-hero-bars">';
    html += '<div>';
    html += '<div class="cashflow-hero-barlabel"><span>Income</span><span>' + formatCurrency(income) + '</span></div>';
    html += '<div class="cashflow-hero-track"><div class="cashflow-hero-fill" style="width:' + incomeW + '%;background:linear-gradient(90deg, var(--accent), var(--blue));"></div></div>';
    html += '</div>';
    html += '<div>';
    html += '<div class="cashflow-hero-barlabel"><span>Bills &amp; spending</span><span>' + formatCurrency(outflow) + '</span></div>';
    html += '<div class="cashflow-hero-track" style="display:flex;">';
    html += '<div class="cashflow-hero-fill" style="width:' + billsBaseW + '%;background:color-mix(in oklab, var(--text-secondary) 45%, transparent);"></div>';
    if (billsOverW > 0) html += '<div class="cashflow-hero-fill" style="width:' + billsOverW + '%;background:var(--red);"></div>';
    html += '</div>';
    html += '</div>';
    html += '</div>';

    html += '</div>';
    return html;
}

function buildNetWorthTrendHtml(ctx) {
    // Only meaningful once there's something to compose a net worth from.
    if (ctx.accounts.length === 0 && ctx.debts.length === 0) return '';

    var nw = ctx.netBalance;

    // Net worth history (may be sparse or missing on new accounts).
    var history = ctx.store.getBalanceHistory().filter(function(h) { return typeof h.netWorth === 'number'; });
    if (history.length > 90) history = history.slice(-90);
    var vals = history.map(function(h) { return h.netWorth; });

    var deltaHtml = '';
    if (history.length >= 2) {
        var first = vals[0];
        var delta = nw - first;
        var pct = first !== 0 ? (delta / Math.abs(first) * 100) : 0;
        var up = delta >= 0;
        var arrow = up
            ? '<polyline points="6 15 12 9 18 15"/>'
            : '<polyline points="6 9 12 15 18 9"/>';
        deltaHtml = '<span class="nw-trend-delta" style="color:' + (up ? 'var(--green)' : 'var(--red)') + ';background:' + (up ? 'var(--green-bg)' : 'var(--red-bg)') + ';">' +
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">' + arrow + '</svg>' +
            Math.abs(pct).toFixed(1) + '%</span>';
    }

    var html = '<div class="card nw-trend">';
    html += '<div class="nw-trend-eyebrow">Net worth</div>';
    html += '<div class="nw-trend-head">';
    html += '<div class="nw-trend-value" style="color:' + (nw >= 0 ? 'var(--text-primary)' : 'var(--red)') + ';">' + formatCurrency(nw) + '</div>';
    html += deltaHtml;
    html += '</div>';

    if (history.length >= 2) {
        var W = 680, H = 120, pd = 10;
        var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
        if (lo === hi) { lo -= 1; hi += 1; }
        var padY = (hi - lo) * 0.12;
        var dmin = lo - padY, dmax = hi + padY;
        var n = vals.length, ih = H - pd * 2;
        var pts = vals.map(function(v, i) {
            var x = n === 1 ? 0 : (i / (n - 1)) * W;
            var y = pd + ih - ((v - dmin) / (dmax - dmin)) * ih;
            return [x, y];
        });
        var line = pts.map(function(p, i) { return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(' ');
        var area = line + ' L ' + W + ' ' + H + ' L 0 ' + H + ' Z';
        var gid = 'nwFill';
        var fmtShort = function(d) { return new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', year: '2-digit' }); };
        html += '<div class="nw-trend-chart">';
        html += '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '" preserveAspectRatio="none">';
        html += '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">';
        html += '<stop offset="0" stop-color="var(--accent)" stop-opacity="0.28"/>';
        html += '<stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>';
        html += '<path d="' + area + '" fill="url(#' + gid + ')"/>';
        html += '<path d="' + line + '" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>';
        html += '</svg>';
        html += '<div class="nw-trend-axis"><span>' + fmtShort(history[0].date) + '</span><span>' + fmtShort(history[history.length - 1].date) + '</span></div>';
        html += '</div>';
    }

    // Component chips (assets positive, liabilities negative).
    var chips = [];
    if (ctx.cashTotal) chips.push({ label: 'Cash', val: ctx.cashTotal, color: 'var(--green)' });
    if (ctx.investmentTotal) chips.push({ label: 'Invested', val: ctx.investmentTotal, color: 'var(--blue)' });
    if (ctx.propertyEquity) chips.push({ label: 'Property', val: ctx.propertyEquity, color: 'var(--purple)' });
    if (ctx.vehicleEquity) chips.push({ label: 'Vehicle', val: ctx.vehicleEquity, color: 'var(--orange)' });
    if (ctx.creditOwed) chips.push({ label: 'Credit owed', val: -ctx.creditOwed, color: 'var(--red)' });
    if (ctx.unlinkedDebtBalance) chips.push({ label: 'Debt', val: -ctx.unlinkedDebtBalance, color: 'var(--yellow)' });
    if (chips.length > 0) {
        html += '<div class="nw-trend-chips">';
        chips.forEach(function(c) {
            html += '<div class="nw-chip"><span class="nw-chip-dot" style="background:' + c.color + ';"></span>' +
                '<span class="nw-chip-label">' + c.label + '</span>' +
                '<span class="nw-chip-val">' + formatCurrency(c.val) + '</span></div>';
        });
        html += '</div>';
    }

    html += '</div>';
    return html;
}

// Bills & Spending trend — how the recurring bill commitment and actual
// monthly spending have moved. For BILLS a downward move is GOOD (green),
// the opposite of net worth. Bill history accrues forward (see
// financialHistory); spending is backfilled from dated expenses.
function buildBillsTrendHtml(ctx) {
    var store = ctx.store;
    var billsNow = monthlyBillCommitment(store.getBills());
    var fh = (store.getFinancialHistory() || []).filter(function(h) { return typeof h.bills === 'number'; });
    var spendSeries = monthlySpendingSeries(store.getExpenses(), 12);

    // Nothing to show until there are bills or spending.
    if (billsNow <= 0 && spendSeries.every(function(s) { return s.spent === 0; })) return '';

    // Down-is-good delta pill (reduced = green).
    function deltaPill(now, prev) {
        if (prev == null) return '';
        var delta = now - prev; // negative = reduced = good
        if (Math.abs(delta) < 0.005) return '<span class="nw-trend-delta" style="color:var(--text-muted);background:var(--bg-input);">no change</span>';
        var down = delta < 0;
        var pct = prev !== 0 ? Math.abs(delta / prev * 100) : 0;
        var arrow = down ? '<polyline points="6 9 12 15 18 9"/>' : '<polyline points="6 15 12 9 18 15"/>';
        return '<span class="nw-trend-delta" style="color:' + (down ? 'var(--green)' : 'var(--red)') + ';background:' + (down ? 'var(--green-bg)' : 'var(--red-bg)') + ';">' +
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">' + arrow + '</svg>' +
            (down ? '-' : '+') + formatCurrency(Math.abs(delta)) + ' (' + pct.toFixed(0) + '%)</span>';
    }

    var prevBills = fh.length >= 2 ? fh[fh.length - 2].bills : null;
    var html = '<div class="card nw-trend">';
    html += '<div class="nw-trend-eyebrow">Monthly bills</div>';
    html += '<div class="nw-trend-head">';
    html += '<div class="nw-trend-value">' + formatCurrency(billsNow) + '</div>';
    html += deltaPill(billsNow, prevBills);
    html += '</div>';
    html += '<div style="font-size:11px;color:var(--text-muted);margin-top:-4px;">' +
        (fh.length >= 2 ? 'vs last month’s ' + formatCurrency(prevBills) : 'Recurring commitment — the trend builds each month as you adjust bills') + '</div>';

    // Bills sparkline (once ≥2 monthly snapshots exist).
    if (fh.length >= 2) {
        var bvals = fh.map(function(h) { return h.bills; });
        html += renderTrendChart(bvals, 'billsFill', 'var(--green)');
        html += '<div class="nw-trend-axis"><span>' + fmtMonth(fh[0].month) + '</span><span>' + fmtMonth(fh[fh.length - 1].month) + '</span></div>';
    }

    // Spending block (backfilled — real history from day one).
    var thisSpent = spendSeries[spendSeries.length - 1].spent;
    var lastSpent = spendSeries[spendSeries.length - 2] ? spendSeries[spendSeries.length - 2].spent : null;
    html += '<div style="border-top:1px solid var(--border);margin-top:14px;padding-top:12px;">';
    html += '<div class="nw-trend-head">';
    html += '<div><div class="nw-trend-eyebrow">Spending this month</div>' +
        '<div style="font-size:20px;font-weight:700;color:var(--text-primary);">' + formatCurrency(thisSpent) + '</div></div>';
    html += deltaPill(thisSpent, lastSpent);
    html += '</div>';
    if (lastSpent != null) {
        html += '<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">vs ' + formatCurrency(lastSpent) + ' last month</div>';
    }
    html += '</div>';

    html += '</div>';
    return html;
}

// Shared area-line sparkline used by the trend widgets.
function renderTrendChart(vals, gid, stroke) {
    if (!vals || vals.length < 2) return '';
    var W = 680, H = 96, pd = 8;
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    if (lo === hi) { lo -= 1; hi += 1; }
    var padY = (hi - lo) * 0.12, dmin = lo - padY, dmax = hi + padY;
    var n = vals.length, ih = H - pd * 2;
    var pts = vals.map(function(v, i) {
        var x = (i / (n - 1)) * W;
        var y = pd + ih - ((v - dmin) / (dmax - dmin)) * ih;
        return [x, y];
    });
    var line = pts.map(function(p, i) { return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(' ');
    var area = line + ' L ' + W + ' ' + H + ' L 0 ' + H + ' Z';
    var s = '<div class="nw-trend-chart"><svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '" preserveAspectRatio="none">';
    s += '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">';
    s += '<stop offset="0" stop-color="' + stroke + '" stop-opacity="0.28"/>';
    s += '<stop offset="1" stop-color="' + stroke + '" stop-opacity="0"/></linearGradient></defs>';
    s += '<path d="' + area + '" fill="url(#' + gid + ')"/>';
    s += '<path d="' + line + '" fill="none" stroke="' + stroke + '" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>';
    s += '</svg></div>';
    return s;
}

function fmtMonth(m) {
    var parts = String(m).split('-');
    return new Date(Number(parts[0]), Number(parts[1]) - 1, 1).toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
}

// Chevron buttons for horizontal stat scrollers (shared by any carousel row)
function scrollerArrowsHtml() {
    return '<button class="stat-scroll-btn" data-dir="-1" aria-label="Scroll left">' +
        '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"/></svg></button>' +
        '<button class="stat-scroll-btn stat-scroll-btn-right" data-dir="1" aria-label="Scroll right">' +
        '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg></button>';
}

function buildStatsGridHtml(ctx) {
    // Single-row carousel: cards keep a fixed width and scroll horizontally
    // (swipe on touch, chevrons on desktop) instead of wrapping into a tall
    // grid — see .stat-scroller in styles.css.
    var html = '<div class="stat-scroller-wrap">' + scrollerArrowsHtml() + '<div class="stat-scroller card-grid">';
    // The flow cards (income / bills / remaining / coverage) follow the
    // This Month / Quarter / Year toggle; balance-sheet cards below are
    // point-in-time and don't.
    var ps = ctx.periodSummary;
    var isMonth = ctx.periodDef.kind === 'month';
    var periodTag = isMonth ? '' : ' &middot; ' + ctx.periodDef.label;
    // Income
    html += '<div class="stat-card green">';
    html += '<div class="label">' + (isMonth ? 'Monthly Income' : 'Income' + periodTag) + '</div>';
    html += '<div class="value">' + formatCurrency(ps.income) + '</div>';
    if (isMonth) {
        html += '<div class="sub">' + formatCurrency(ctx.userPayMonthly) + ' pay';
        if (ctx.otherIncomeMonthly > 0) html += ' + ' + formatCurrency(ctx.otherIncomeMonthly) + ' other';
        if (ctx.depMonthlyPay > 0) html += ' + ' + formatCurrency(ctx.depMonthlyPay) + ' ' + escapeHtml(ctx.depName);
        html += '</div>';
    } else {
        html += '<div class="sub">' + formatCurrency(ctx.userMonthlyIncome) + '/mo &times; ' + ctx.periodDef.monthCount + ' months</div>';
    }
    html += '</div>';
    // Total Bills
    html += '<div class="stat-card red">';
    html += '<div class="label">Total Bills' + periodTag + '</div>';
    html += '<div class="value">' + formatCurrency(ps.outflow) + '</div>';
    var billsSub = '';
    if (ps.income > 0) {
        billsSub = (ps.outflow / ps.income * 100).toFixed(1) + '% of income';
    } else {
        billsSub = ctx.bills.filter(function(b) { return !b.frozen; }).length + ' active bills';
    }
    if (ctx.depEnabled && ps.coverageTotal > 0) {
        billsSub += ' &middot; ' + ctx.depCoveredBills.length + ' covering ' + escapeHtml(ctx.depName);
    }
    html += '<div class="sub">' + billsSub + '</div></div>';
    // Remaining
    html += '<div class="stat-card ' + (ps.remaining >= 0 ? 'blue' : 'orange') + '">';
    html += '<div class="label">Remaining' + periodTag + '</div>';
    html += '<div class="value">' + formatCurrency(ps.remaining) + '</div>';
    html += '<div class="sub">' + (ps.income > 0 ? (ps.remaining / ps.income * 100).toFixed(1) + '% of income' : 'After all bills') + '</div></div>';
    // Dependent coverage
    if (ctx.depEnabled) {
        html += '<div class="stat-card purple">';
        html += '<div class="label">Covering ' + escapeHtml(ctx.depName) + periodTag + '</div>';
        html += '<div class="value">' + formatCurrency(ps.coverageTotal) + '</div>';
        html += '<div class="sub">' + ctx.depCoveredBills.length + ' of ' + ctx.dependentBills.length + ' bills</div></div>';
    }
    // Bank Balance
    var bankAccounts = ctx.accounts.filter(function(a) { return a.type === 'checking' || a.type === 'savings'; });
    if (bankAccounts.length > 0) {
        html += '<div class="stat-card ' + (ctx.cashTotal >= 0 ? 'green' : 'red') + '">';
        html += '<div class="label">Bank Balance</div>';
        html += '<div class="value">' + formatCurrency(ctx.cashTotal) + '</div>';
        html += '<div class="sub">' + bankAccounts.length + ' account' + (bankAccounts.length !== 1 ? 's' : '') + ' tracked</div></div>';
    }
    // Investments
    if (ctx.investmentTotal > 0) {
        var invAccounts = ctx.accounts.filter(function(a) { return a.type === 'investment' || a.type === 'retirement'; });
        html += '<div class="stat-card green">';
        html += '<div class="label">Investments</div>';
        html += '<div class="value">' + formatCurrency(ctx.investmentTotal) + '</div>';
        html += '<div class="sub">' + invAccounts.length + ' account' + (invAccounts.length !== 1 ? 's' : '') + '</div></div>';
    }
    // Property Equity
    if (ctx.accounts.filter(function(a) { return a.type === 'property'; }).length > 0) {
        html += '<div class="stat-card ' + (ctx.propertyEquity >= 0 ? 'green' : 'red') + '">';
        html += '<div class="label">Property Equity</div>';
        html += '<div class="value">' + formatCurrency(ctx.propertyEquity) + '</div>';
        html += '<div class="sub">' + ctx.accounts.filter(function(a) { return a.type === 'property'; }).map(function(a) { return escapeHtml(a.name); }).join(', ') + '</div></div>';
    }
    // Vehicle Equity
    if (ctx.accounts.filter(function(a) { return a.type === 'vehicle'; }).length > 0) {
        html += '<div class="stat-card ' + (ctx.vehicleEquity >= 0 ? 'green' : 'red') + '">';
        html += '<div class="label">Vehicle Equity</div>';
        html += '<div class="value">' + formatCurrency(ctx.vehicleEquity) + '</div>';
        html += '<div class="sub">' + ctx.accounts.filter(function(a) { return a.type === 'vehicle'; }).map(function(a) { return escapeHtml(a.name); }).join(', ') + '</div></div>';
    }
    // Net Worth
    if (ctx.accounts.length > 0 || ctx.debts.length > 0) {
        html += '<div class="stat-card ' + (ctx.netBalance >= 0 ? 'blue' : 'red') + '">';
        html += '<div class="label">Net Worth</div>';
        html += '<div class="value">' + formatCurrency(ctx.netBalance) + '</div>';
        var parts = [];
        if (ctx.cashTotal > 0) parts.push(formatCurrency(ctx.cashTotal) + ' cash');
        if (ctx.investmentTotal > 0) parts.push(formatCurrency(ctx.investmentTotal) + ' invested');
        if (ctx.propertyEquity !== 0) parts.push(formatCurrency(Math.abs(ctx.propertyEquity)) + ' property');
        if (ctx.vehicleEquity !== 0) parts.push(formatCurrency(Math.abs(ctx.vehicleEquity)) + ' vehicles');
        if (ctx.creditOwed > 0) parts.push(formatCurrency(ctx.creditOwed) + ' credit owed');
        if (ctx.unlinkedDebtBalance > 0) parts.push(formatCurrency(ctx.unlinkedDebtBalance) + ' debt');
        html += '<div class="sub">' + (parts.length > 0 ? parts.join(' &middot; ') : 'No assets or debts tracked') + '</div></div>';
    }
    // Credit Scores
    if (ctx.userScore) {
        html += '<div class="stat-card">';
        html += '<div class="label">' + escapeHtml(ctx.userName) + '\'s Credit Score</div>';
        html += '<div class="value" style="color:' + ctx.userRating.color + ';">' + ctx.userScore + '</div>';
        html += '<div class="sub">' + ctx.userRating.label + '</div></div>';
    }
    if (ctx.dependentScore) {
        html += '<div class="stat-card">';
        html += '<div class="label">' + escapeHtml(ctx.depName) + '\'s Credit Score</div>';
        html += '<div class="value" style="color:' + ctx.dependentRating.color + ';">' + ctx.dependentScore + '</div>';
        html += '<div class="sub">' + ctx.dependentRating.label + '</div></div>';
    }
    html += '</div></div>';
    return html;
}

function buildPayPeriodsHtml(ctx) {
    if (ctx.payPeriods.length === 0) {
        return '<div class="card mb-24" style="border-color:var(--yellow);">' +
            '<div class="flex-between"><div>' +
            '<h3 class="text-yellow">Set Up Pay Dates</h3>' +
            '<p style="font-size:13px;color:var(--text-secondary);margin-top:4px;">Go to <strong>Settings</strong> and add your pay dates to see a breakdown of available money between each payday.</p>' +
            '</div></div></div>';
    }
    var currentIdx = ctx.payPeriods.findIndex(function(p) { return p.isCurrent; });
    if (currentIdx === -1) currentIdx = 0;
    var startIdx = Math.max(0, Math.min(currentIdx + periodOffset, ctx.payPeriods.length - 1));
    var visiblePeriods = ctx.payPeriods.slice(startIdx, startIdx + 2);
    var canGoPrev = startIdx > 0;
    var canGoNext = startIdx + 2 < ctx.payPeriods.length;
    var showingCurrent = periodOffset === 0;

    var html = '<div class="card mb-24">';
    html += '<div class="flex-between mb-16"><h3>Pay Period Breakdown</h3>';
    html += '<div class="flex-align-center gap-8">';
    html += '<button class="btn-icon" id="period-prev"' + (!canGoPrev ? ' disabled style="opacity:0.3;cursor:default;"' : '') + '>';
    html += '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg></button>';
    if (!showingCurrent) html += '<button class="btn btn-secondary btn-sm" id="period-today" style="font-size:11px;padding:2px 8px;">Current</button>';
    html += '<button class="btn-icon" id="period-next"' + (!canGoNext ? ' disabled style="opacity:0.3;cursor:default;"' : '') + '>';
    html += '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg></button>';
    html += '</div></div>';

    html += '<div style="display:flex;flex-direction:column;gap:12px;">';
    visiblePeriods.forEach(function(period) {
        var availableClass = period.available >= 0 ? 'text-green' : 'text-red';
        var isCurrent = period.isCurrent;
        var borderStyle = isCurrent ? 'border-color:var(--accent);background:var(--accent-bg);' : '';
        html += '<div class="card" style="padding:16px;' + borderStyle + '">';
        html += '<div class="flex-between mb-16"><div>';
        html += '<div style="font-size:14px;font-weight:700;">';
        if (isCurrent) html += '<span style="display:inline-block;width:8px;height:8px;background:var(--accent);border-radius:50%;margin-right:6px;"></span>';
        html += period.label + '</div>';
        html += '<div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">' + period.startLabel + ' &rarr; ' + period.endLabel + '</div>';
        html += '</div><div style="text-align:right;">';
        html += '<div class="' + availableClass + '" style="font-size:20px;font-weight:700;">' + formatCurrency(period.available) + '</div>';
        html += '<div style="font-size:11px;color:var(--text-secondary);">available</div>';
        html += '</div></div>';
        var barWidth = Math.min(100, period.billsTotal > 0 && (ctx.income.user.payAmount + period.otherIncomeTotal) > 0 ? (period.billsTotal / (ctx.income.user.payAmount + period.otherIncomeTotal) * 100) : 0);
        html += '<div style="background:var(--bg-input);border-radius:8px;height:8px;overflow:hidden;margin-bottom:12px;">';
        html += '<div style="height:100%;width:' + barWidth + '%;background:' + (period.available >= 0 ? 'var(--accent)' : 'var(--red)') + ';border-radius:8px;"></div></div>';
        html += '<div class="flex-between" style="font-size:12px;color:var(--text-secondary);margin-bottom:8px;">';
        html += '<span>Income: <strong class="text-green">' + formatCurrency(ctx.income.user.payAmount) + (period.otherIncomeTotal > 0 ? ' + ' + formatCurrency(period.otherIncomeTotal) : '') + '</strong></span>';
        html += '<span>Bills: <strong class="text-red">' + formatCurrency(period.billsTotal) + '</strong></span></div>';
        // Income items
        if (period.income.length > 0) {
            html += '<div style="border-top:1px solid var(--border);padding-top:8px;margin-bottom:4px;">';
            period.income.forEach(function(inc) {
                html += '<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;font-size:12px;color:var(--green);">';
                html += '<span>' + escapeHtml(inc.name) + ' <span class="text-muted">(' + inc.payDay + getOrdinal(inc.payDay) + ')</span></span>';
                html += '<span class="font-bold">+' + formatCurrency(inc.amount) + '</span></div>';
            });
            html += '</div>';
        }
        // Bill items
        if (period.bills.length > 0) {
            html += '<div style="border-top:1px solid var(--border);padding-top:8px;">';
            period.bills.forEach(function(bill) {
                var isPaid = !bill._virtual && ctx.store.isBillPaid(bill.id, ctx.year, ctx.month);
                var isVirtual = bill._virtual;
                var isExcluded = bill.excludeFromTotal;
                var style = '';
                if (isPaid) style += 'opacity:0.4;text-decoration:line-through;';
                if (isVirtual) style += 'color:var(--purple);';
                if (isExcluded) style += 'opacity:0.45;';
                html += '<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;font-size:12px;' + style + '">';
                html += '<span>' + escapeHtml(bill.name) + ' <span class="text-muted">(' + bill.dueDay + getOrdinal(bill.dueDay) + ')</span>';
                if (isExcluded) html += ' <span style="font-size:9px;color:var(--yellow);">EXCL</span>';
                html += '</span>';
                html += '<span class="font-bold">' + formatCurrency(bill.amount) + '</span></div>';
            });
            html += '</div>';
        } else {
            html += '<div style="font-size:12px;color:var(--text-muted);padding-top:4px;">No bills due this period</div>';
        }
        html += '</div>';
    });
    html += '</div></div>';
    return html;
}

function buildMonthlyProgressHtml(ctx) {
    var progressPct = (ctx.totalBills + ctx.depCoverageTotal) > 0 ? (ctx.paidTotal / (ctx.totalBills + ctx.depCoverageTotal) * 100) : 0;
    var html = '<div class="card">';
    html += '<div class="flex-between mb-16"><h3>Monthly Progress</h3>';
    html += '<span class="text-muted" style="font-size:13px;">' + ctx.paidBills.length + '/' + ctx.bills.filter(function(b) { return !b.frozen; }).length + ' paid</span></div>';
    html += '<div style="background:var(--bg-input);border-radius:8px;height:12px;overflow:hidden;margin-bottom:12px;">';
    html += '<div style="height:100%;width:' + progressPct + '%;background:var(--green);border-radius:8px;transition:width 0.3s;"></div></div>';
    html += '<div class="flex-between">';
    html += '<span class="text-green" style="font-size:13px;font-weight:600;">Paid: ' + formatCurrency(ctx.paidTotal) + '</span>';
    html += '<span class="text-red" style="font-size:13px;font-weight:600;">Remaining: ' + formatCurrency(ctx.unpaidTotal + ctx.depCoverageTotal) + '</span>';
    html += '</div></div>';
    return html;
}

function buildUpcomingBillsHtml(ctx) {
    var html = '<div class="card">';
    html += '<h3 class="mb-16">Upcoming Bills (Next 7 Days)</h3>';
    html += '<div class="upcoming-list">';
    if (ctx.upcoming.length === 0) {
        html += '<div class="text-muted" style="padding:12px;font-size:13px;">No upcoming bills in the next 7 days</div>';
    }
    ctx.upcoming.forEach(function(bill) {
        html += '<div class="upcoming-item ' + (bill.isOverdue ? 'overdue' : '') + ' ' + (bill.isDueSoon ? 'due-soon' : '') + '">';
        html += '<div><div class="bill-name">' + escapeHtml(bill.name) + '</div>';
        html += '<div class="bill-due">';
        if (bill.daysUntil < 0) {
            html += '<span class="text-red">Overdue by ' + Math.abs(bill.daysUntil) + ' day' + (Math.abs(bill.daysUntil) !== 1 ? 's' : '') + '</span>';
        } else if (bill.daysUntil === 0) {
            html += '<span class="text-orange">Due today</span>';
        } else {
            html += 'Due in ' + bill.daysUntil + ' day' + (bill.daysUntil !== 1 ? 's' : '');
        }
        html += ' &middot; ' + escapeHtml(bill.paymentSource || 'No source');
        html += '</div></div>';
        html += '<div class="bill-amount">' + formatCurrency(bill.amount) + '</div></div>';
    });
    html += '</div></div>';
    return html;
}

function buildSpendingCategoryHtml(ctx) {
    var categoryTotals = {};
    ctx.bills.filter(function(b) { return !b.frozen && !b.excludeFromTotal; }).forEach(function(bill) {
        var cat = bill.category || 'Uncategorized';
        if (!categoryTotals[cat]) categoryTotals[cat] = { total: 0, count: 0, paid: 0 };
        var amt = bill.amount;
        if (bill.frequency === 'per-paycheck') amt = bill.amount * ctx.payDatesThisMonth;
        else if (bill.frequency === 'twice-monthly') amt = bill.amount * Math.min(ctx.payDatesThisMonth, 2);
        else if (bill.frequency === 'weekly') amt = bill.amount * ctx.countDayOfWeekInMonth((bill.dueDay || 0) % 7, ctx.year, ctx.month);
        else if (bill.frequency === 'biweekly') amt = bill.amount * Math.ceil(ctx.countDayOfWeekInMonth((bill.dueDay || 0) % 7, ctx.year, ctx.month) / 2);
        else if (bill.frequency === 'every-4-weeks') amt = bill.amount * ((expandBillOccurrences(bill, new Date(ctx.year, ctx.month, 1), new Date(ctx.year, ctx.month + 1, 0), []) || []).length);
        else if (bill.frequency === 'every-2-months') amt = ((ctx.month - (bill.dueMonth != null ? bill.dueMonth : 0)) % 2 + 2) % 2 === 0 ? bill.amount : 0;
        else if (bill.frequency === 'yearly') amt = bill.dueMonth === ctx.month ? bill.amount : 0;
        else if (bill.frequency === 'semi-annual') {
            var secondMonth = (bill.dueMonth + 6) % 12;
            amt = (bill.dueMonth === ctx.month || secondMonth === ctx.month) ? bill.amount : 0;
        }
        if (amt > 0) {
            categoryTotals[cat].total += amt;
            categoryTotals[cat].count++;
            if (ctx.store.isBillPaid(bill.id, ctx.year, ctx.month)) {
                categoryTotals[cat].paid += amt;
            }
        }
    });
    var sorted = Object.entries(categoryTotals).sort(function(a, b) { return b[1].total - a[1].total; });
    if (sorted.length === 0) return '';
    var maxTotal = sorted[0][1].total;
    var categoryColors = {
        'Mortgage': 'var(--blue)', 'Housing': 'var(--accent)', 'Necessity': 'var(--green)',
        'Credit Card': 'var(--red)', 'Subscription': 'var(--purple)', 'Car': 'var(--orange)',
        'Insurance': 'var(--yellow)', 'Utilities': 'var(--teal, #2dd4bf)', 'INTERNET': 'var(--cyan)',
        'Storage': 'var(--text-secondary)'
    };
    var html = '<div class="card mt-16"><h3 class="mb-16">Spending by Category</h3>';
    html += '<div style="display:flex;flex-direction:column;gap:10px;">';
    sorted.forEach(function(entry) {
        var cat = entry[0], data = entry[1];
        var pct = maxTotal > 0 ? (data.total / maxTotal * 100) : 0;
        var incomePct = ctx.userMonthlyIncome > 0 ? (data.total / ctx.userMonthlyIncome * 100).toFixed(1) : '0';
        var barColor = categoryColors[cat] || 'var(--accent)';
        html += '<div><div class="flex-between" style="margin-bottom:4px;">';
        html += '<span style="font-size:13px;font-weight:600;">' + escapeHtml(cat) + '</span>';
        html += '<span style="font-size:13px;font-weight:700;">' + formatCurrency(data.total) + ' <span class="text-muted" style="font-weight:400;font-size:11px;">(' + incomePct + '%)</span></span></div>';
        html += '<div style="background:var(--bg-input);border-radius:6px;height:8px;overflow:hidden;">';
        html += '<div style="height:100%;width:' + pct + '%;background:' + barColor + ';border-radius:6px;transition:width 0.3s;"></div></div>';
        html += '<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">' + data.count + ' bill' + (data.count !== 1 ? 's' : '') + ' &middot; ' + formatCurrency(data.paid) + ' paid</div></div>';
    });
    html += '</div>';
    html += '<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);">';
    html += '<div class="flex-between" style="font-size:13px;">';
    html += '<span style="font-weight:600;">Total Monthly Spending</span>';
    html += '<span style="font-weight:700;">' + formatCurrency(ctx.totalBills + ctx.depCoverageTotal);
    if (ctx.userMonthlyIncome > 0) {
        html += ' <span class="text-muted" style="font-weight:400;font-size:11px;">(' + ((ctx.totalBills + ctx.depCoverageTotal) / ctx.userMonthlyIncome * 100).toFixed(1) + '% of income)</span>';
    }
    html += '</span></div></div></div>';
    return html;
}

function buildPaymentSourcesHtml(ctx) {
    var html = '<div class="card mt-16"><h3 class="mb-16">Bills by Payment Source</h3>';
    html += '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;">';
    html += getPaymentSourceBreakdown(ctx.bills, ctx.store, ctx.year, ctx.month);
    html += '</div></div>';
    return html;
}

function buildDependentAlertHtml(ctx) {
    if (!ctx.depEnabled || ctx.income.dependent.employed) return '';
    var html = '<div class="card mt-16" style="border-color:var(--orange);">';
    html += '<div class="flex-between mb-16"><h3 class="text-orange">' + escapeHtml(ctx.depName) + ' Coverage Alert</h3></div>';
    html += '<p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px;">';
    html += escapeHtml(ctx.depName) + ' is currently marked as unemployed. You are covering ' + ctx.depCoveredBills.length + ' of their bills totaling ';
    html += '<strong class="text-orange">' + formatCurrency(ctx.depCoverageTotal) + '</strong>/month.</p>';
    html += '<p style="font-size:13px;color:var(--text-secondary);">';
    html += escapeHtml(ctx.depName) + '\'s total bills: <strong>' + formatCurrency(ctx.dependentBills.reduce(function(s, b) { return s + b.amount; }, 0)) + '</strong> &middot; ';
    html += 'Full income when employed: <strong>' + formatCurrency(frequencyToMonthly(ctx.income.dependent.payAmount || 0, ctx.income.dependent.frequency || 'monthly')) + '</strong>/month</p></div>';
    return html;
}

// ─────────────────────────────────────────────
// EDIT MODE UI
// ─────────────────────────────────────────────

function buildEditToolbarHtml(layout) {
    var hiddenCount = layout.hidden.length;
    var html = '<div class="dashboard-edit-toolbar card mb-16">';
    html += '<div class="flex-between">';
    html += '<div><div style="font-size:14px;font-weight:600;">Customize Dashboard</div>';
    html += '<div style="font-size:12px;color:var(--text-secondary);">Drag to reorder or use arrows. Click the eye icon to hide widgets.</div></div>';
    html += '<div style="display:flex;gap:8px;align-items:center;">';
    html += '<button class="btn btn-secondary btn-sm" id="dashboard-reset-layout">Reset</button>';
    html += '<button class="btn btn-primary btn-sm" id="dashboard-done-edit">Done</button>';
    html += '</div></div>';
    if (hiddenCount > 0) {
        html += '<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);">';
        html += '<div style="font-size:12px;color:var(--text-muted);margin-bottom:8px;">Hidden Widgets (' + hiddenCount + ')</div>';
        html += '<div style="display:flex;flex-wrap:wrap;gap:8px;">';
        layout.hidden.forEach(function(id) {
            var w = DASHBOARD_WIDGETS.find(function(w) { return w.id === id; });
            html += '<button class="btn btn-secondary btn-sm widget-show-btn" data-show-id="' + id + '" style="font-size:12px;">';
            html += (w ? w.icon + ' ' : '') + (w ? w.label : id);
            html += ' <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" style="margin-left:4px;vertical-align:middle;"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
            html += '</button>';
        });
        html += '</div></div>';
    }
    html += '</div>';
    return html;
}

function wrapWidgetForEdit(id, innerHtml) {
    var w = DASHBOARD_WIDGETS.find(function(w) { return w.id === id; });
    var label = w ? w.label : id;
    var html = '<div class="dashboard-widget-wrapper" data-widget-id="' + id + '" draggable="true">';
    html += '<div class="widget-drag-handle">';
    // Grip icon (desktop)
    html += '<svg class="widget-grip-icon" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" opacity="0.4">';
    html += '<circle cx="9" cy="5" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="9" cy="19" r="1.5"/>';
    html += '<circle cx="15" cy="5" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="15" cy="19" r="1.5"/></svg>';
    html += '<span class="widget-label">' + label + '</span>';
    // Mobile move controls
    html += '<div class="widget-mobile-controls">';
    html += '<button class="btn-icon widget-move-up" data-move-id="' + id + '" title="Move up">';
    html += '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15"/></svg></button>';
    html += '<button class="btn-icon widget-move-down" data-move-id="' + id + '" title="Move down">';
    html += '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg></button>';
    html += '</div>';
    // Hide button
    html += '<button class="btn-icon widget-hide-btn" data-hide-id="' + id + '" title="Hide this widget">';
    html += '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">';
    html += '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/>';
    html += '<path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/>';
    html += '<line x1="1" y1="1" x2="23" y2="23"/></svg></button>';
    html += '</div>';
    html += innerHtml;
    html += '</div>';
    return html;
}

// ─────────────────────────────────────────────
// MAIN RENDER
// ─────────────────────────────────────────────

export function renderDashboard(container, store, subTab) {
    // Handle sub-tab routing
    if (subTab === 'reports') {
        activeDashboardTab = 'reports';
    } else {
        activeDashboardTab = 'overview';
    }

    if (activeDashboardTab === 'reports') {
        renderReportsTab(container, store);
        return;
    }

    // Reset period offset to current period on each navigation to dashboard
    if (!dashboardEditMode) periodOffset = 0;
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    // Apply any pending auto-ticks before reading paid state (no-op unless
    // the auto-tick setting is enabled).
    store.reconcileAutoPayBills(now);

    const userName = store.getUserName();
    const depName = store.getDependentName();
    const depEnabled = store.isDependentEnabled();
    const income = store.getIncome();
    const bills = store.getBills();
    const dependentBills = bills.filter(b => b.owner === 'dependent');
    const payDates = store.getPayDates();

    // Calculate totals (via shared financial-service helper)
    const paySchedule = store.getPaySchedule();
    const otherIncome = store.getOtherIncome();
    const combineDepIncome = income.combineDependentIncome !== false;
    const monthlyMultiplier = getMonthlyMultiplier(paySchedule.frequency);
    const {
        userPayMonthly,
        otherIncomeMonthly,
        depMonthlyPay: rawDepMonthly,
    } = calculateMonthlyIncome(income, otherIncome, paySchedule);
    const depMonthlyPay = depEnabled && combineDepIncome ? rawDepMonthly : 0;
    const userMonthlyIncome = userPayMonthly + otherIncomeMonthly + depMonthlyPay;
    const countDayOfWeekInMonth = (targetDay, yr, mo) => {
        const lastOfMonth = new Date(yr, mo + 1, 0);
        let count = 0;
        let d = new Date(yr, mo, 1);
        while (d.getDay() !== targetDay) d = addDays(d, 1);
        while (d <= lastOfMonth) { count++; d = addDays(d, 7); }
        return count;
    };
    const payDatesAll = store.getPayDates();
    const payDatesThisMonth = payDatesAll.filter(d => d.getFullYear() === year && d.getMonth() === month).length || 2;

    // Actual-month bill totals via the shared engine (billTotalForMonth is
    // the single source for per-frequency month math — no more inline copy).
    const payDateObjsThisMonth = payDatesAll.filter(d => d.getFullYear() === year && d.getMonth() === month);
    const totalBills = billTotalForMonth(bills, year, month, payDateObjsThisMonth);
    const paidBills = bills.filter(b => store.isBillPaid(b.id, year, month) && !b.frozen && !b.excludeFromTotal);
    const paidTotal = billTotalForMonth(paidBills, year, month, payDateObjsThisMonth);
    const unpaidTotal = totalBills - paidTotal;

    const depCoveredBills = depEnabled ? dependentBills.filter(b => b.userCovering) : [];
    const depCoverageTotal = depCoveredBills.reduce((sum, b) => sum + b.amount, 0);
    const remaining = userMonthlyIncome - totalBills - depCoverageTotal;

    // Multi-month aggregate for the This Month / Quarter / Year toggle.
    // Bills are computed per calendar month (yearly bills land only in
    // their due month, every-2-months in alternating months, etc).
    const periodDef = getPeriodDef(dashboardPeriod, now);
    const periodSummary = computePeriodSummary({
        bills,
        coveredDependentBills: depCoveredBills,
        paySchedule,
        monthlyIncome: userMonthlyIncome,
    }, periodDef.startYear, periodDef.startMonth, periodDef.monthCount);

    const accounts = store.getAccounts();
    const cashTotal = accounts.filter(a => a.type === 'checking' || a.type === 'savings').reduce((s, a) => s + a.balance, 0);
    const creditOwed = accounts.filter(a => a.type === 'credit').reduce((s, a) => s + a.balance, 0);
    const investmentTotal = accounts.filter(a => a.type === 'investment' || a.type === 'retirement').reduce((s, a) => s + a.balance, 0);
    const propertyEquity = accounts.filter(a => a.type === 'property').reduce((s, a) => s + (a.balance - (a.amountOwed || 0)), 0);
    const vehicleEquity = accounts.filter(a => a.type === 'vehicle').reduce((s, a) => s + (a.balance - (a.amountOwed || 0)), 0);
    const debts = store.getDebts();
    const unlinkedDebtBalance = debts.filter(d => !d.linkedAccountId).reduce((s, d) => s + (d.currentBalance || 0), 0);
    const totalDebtBalance = debts.reduce((s, d) => s + (d.currentBalance || 0), 0);
    const netBalance = cashTotal + investmentTotal + propertyEquity + vehicleEquity - creditOwed - unlinkedDebtBalance;

    const creditScores = store.getCreditScores();
    const userScore = creditScores.user ? creditScores.user.score : null;
    const userRating = userScore ? getScoreRating(userScore) : null;
    const dependentScore = depEnabled && creditScores.dependent ? creditScores.dependent.score : null;
    const dependentRating = dependentScore ? getScoreRating(dependentScore) : null;

    // Bills that went unpaid last month lead the upcoming list as overdue —
    // getUpcomingBills only looks 5 days back, so month-rollover misses would
    // otherwise never surface here.
    const todayMidnight = new Date(year, month, now.getDate());
    const overdueCarry = getOverdueCarryForwards(bills, (id, py, pm) => store.isBillPaid(id, py, pm), now)
        .map(b => {
            const dueDate = new Date(b._overdueFrom.year, b._overdueFrom.month, b._overdueFrom.day);
            return {
                ...b,
                daysUntil: Math.round((dueDate - todayMidnight) / 86400000),
                isPaid: false,
                isOverdue: true,
                isDueSoon: false,
            };
        });
    const upcoming = [...overdueCarry, ...getUpcomingBills(bills, store, 7)];
    const payPeriods = buildPayPeriods(payDates, bills, store, income, year, month, depCoveredBills, otherIncome);

    // Context object passed to widget builders
    const ctx = {
        store, year, month, userName, depName, depEnabled, income, bills, dependentBills,
        payDates, paySchedule, otherIncome, userPayMonthly, otherIncomeMonthly, depMonthlyPay,
        userMonthlyIncome, payDatesThisMonth, countDayOfWeekInMonth, totalBills, paidBills,
        paidTotal, unpaidTotal, depCoveredBills, depCoverageTotal, remaining, accounts,
        cashTotal, creditOwed, investmentTotal, propertyEquity, vehicleEquity, debts,
        unlinkedDebtBalance, totalDebtBalance, netBalance, creditScores, userScore, userRating,
        dependentScore, dependentRating, upcoming, payPeriods, periodDef, periodSummary
    };

    // Widget renderers map
    const widgetRenderers = {
        'cashflow-hero':     () => buildCashflowHeroHtml(ctx),
        'stats-grid':        () => buildStatsGridHtml(ctx),
        'net-worth-trend':   () => buildNetWorthTrendHtml(ctx),
        'bills-trend':       () => buildBillsTrendHtml(ctx),
        'health-score':      () => buildHealthScoreHtml(ctx),
        'pay-periods':       () => buildPayPeriodsHtml(ctx),
        'monthly-progress':  () => buildMonthlyProgressHtml(ctx),
        'upcoming-bills':    () => buildUpcomingBillsHtml(ctx),
        'spending-category': () => buildSpendingCategoryHtml(ctx),
        'payment-sources':   () => buildPaymentSourcesHtml(ctx),
        'savings-goals':     () => renderSavingsGoals(store),
        'budget-health':     () => buildBudgetHealthHtml(store),
        'smart-insights':    () => buildSmartInsightsHtml(ctx),
    };

    const layout = store.getDashboardLayout();

    // Build widgets HTML in layout order.
    // View mode arranges widgets into two columns — wide widgets in the main
    // column, compact ones in a right-hand rail (health score, upcoming
    // bills, …), collapsing to a single column on narrow screens. Edit mode
    // keeps one flat list so drag-reordering stays simple; the saved order
    // controls the sequence within each column.
    var RAIL_WIDGETS = ['health-score', 'upcoming-bills', 'savings-goals', 'budget-health', 'smart-insights'];
    var editHtml = '';
    var mainHtml = '';
    var railHtml = '';
    layout.order.forEach(function(id) {
        if (layout.hidden.includes(id)) return;
        var renderer = widgetRenderers[id];
        if (!renderer) return;
        var html = renderer();
        if (!html || html.trim() === '') return;
        if (dashboardEditMode) {
            editHtml += wrapWidgetForEdit(id, html);
        } else if (RAIL_WIDGETS.includes(id)) {
            railHtml += html;
        } else {
            mainHtml += html;
        }
    });

    var widgetsHtml = dashboardEditMode
        ? editHtml
        : '<div class="dashboard-columns">' +
              '<div class="dashboard-main">' + mainHtml + '</div>' +
              (railHtml ? '<aside class="dashboard-rail">' + railHtml + '</aside>' : '') +
          '</div>';

    // Dependent alert (not a widget, always shown when applicable)
    var depAlertHtml = buildDependentAlertHtml(ctx);

    // Page header
    var gearSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">' +
        '<circle cx="12" cy="12" r="3"/>' +
        '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

    // Time-of-day greeting (matches the design mock: date above, greeting as title)
    var hour = now.getHours();
    var greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    var firstName = String(userName || '').trim().split(' ')[0] || 'there';

    container.innerHTML =
        '<div class="page-header">' +
            '<div>' +
                '<div class="subtitle" style="margin-bottom:2px;">' + new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) + '</div>' +
                '<h2>' + greeting + ', ' + escapeHtml(firstName) + '</h2>' +
            '</div>' +
            '<button class="btn-icon" id="dashboard-customize-btn" title="Customize dashboard">' + gearSvg + '</button>' +
        '</div>' +
        '<div class="filters" style="margin-bottom:20px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">' +
            '<div style="display:flex;gap:8px;">' +
                '<button class="filter-chip active" data-tab="overview">Overview</button>' +
                '<button class="filter-chip" data-tab="reports">Reports</button>' +
            '</div>' +
            '<div style="display:flex;gap:8px;" id="dashboard-period-toggle">' +
                '<button class="filter-chip' + (dashboardPeriod === 'month' ? ' active' : '') + '" data-period="month">This Month</button>' +
                '<button class="filter-chip' + (dashboardPeriod === 'quarter' ? ' active' : '') + '" data-period="quarter">Quarter</button>' +
                '<button class="filter-chip' + (dashboardPeriod === 'year' ? ' active' : '') + '" data-period="year">Year</button>' +
            '</div>' +
        '</div>' +
        (dashboardEditMode ? buildEditToolbarHtml(layout) : '') +
        '<div id="dashboard-widgets-container">' + widgetsHtml + '</div>' +
        depAlertHtml;

    // ── Event Handlers ──

    // Pay period navigation
    const prevBtn = container.querySelector('#period-prev');
    const nextBtn = container.querySelector('#period-next');
    const todayBtn = container.querySelector('#period-today');

    // Period toggle (This Month / Quarter / Year) — re-renders with the
    // matching aggregate.
    container.querySelectorAll('#dashboard-period-toggle [data-period]').forEach(function(btn) {
        btn.addEventListener('click', function() {
            if (dashboardPeriod === btn.dataset.period) return;
            dashboardPeriod = btn.dataset.period;
            renderDashboard(container, store);
        });
    });

    // Stat carousel — chevrons scroll by ~a viewport, and hide at the ends
    // (or entirely when everything already fits).
    container.querySelectorAll('.stat-scroller-wrap').forEach(function(wrap) {
        var scroller = wrap.querySelector('.stat-scroller');
        var leftBtn = wrap.querySelector('[data-dir="-1"]');
        var rightBtn = wrap.querySelector('[data-dir="1"]');
        var update = function() {
            var atStart = scroller.scrollLeft <= 4;
            var atEnd = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 4;
            leftBtn.style.display = atStart ? 'none' : '';
            rightBtn.style.display = atEnd ? 'none' : '';
        };
        [leftBtn, rightBtn].forEach(function(btn) {
            btn.addEventListener('click', function() {
                scroller.scrollBy({ left: parseInt(btn.dataset.dir, 10) * scroller.clientWidth * 0.8, behavior: 'smooth' });
            });
        });
        scroller.addEventListener('scroll', update, { passive: true });
        window.requestAnimationFrame(update);
    });

    // Savings Goals event handlers
    setupSavingsGoalHandlers(container, store);

    // Smart Insights event handlers
    setupSmartInsightsHandlers(container, store, ctx);

    if (prevBtn) {
        prevBtn.addEventListener('click', () => {
            periodOffset--;
            renderDashboard(container, store);
        });
    }
    if (nextBtn) {
        nextBtn.addEventListener('click', () => {
            periodOffset++;
            renderDashboard(container, store);
        });
    }
    if (todayBtn) {
        todayBtn.addEventListener('click', () => {
            periodOffset = 0;
            renderDashboard(container, store);
        });
    }

    // Tab switching
    container.querySelectorAll('.filters .filter-chip[data-tab]').forEach(function(chip) {
        chip.addEventListener('click', function() {
            var tab = chip.dataset.tab;
            activeDashboardTab = tab;
            if (tab === 'overview') {
                window.location.hash = 'dashboard';
            } else {
                window.location.hash = 'dashboard/' + tab;
            }
        });
    });

    // Customize button
    const customizeBtn = container.querySelector('#dashboard-customize-btn');
    if (customizeBtn) {
        customizeBtn.addEventListener('click', () => {
            dashboardEditMode = true;
            renderDashboard(container, store);
        });
    }

    // Widget carousel — dots sync with scroll position + click-to-scroll
    const carousel = container.querySelector('.widget-carousel');
    const dots = container.querySelectorAll('.widget-carousel-dot');
    if (carousel && dots.length > 0) {
        const children = carousel.children;
        // Click dot → smooth-scroll to that widget
        dots.forEach(function(dot) {
            dot.addEventListener('click', function() {
                const idx = parseInt(dot.dataset.index, 10);
                if (children[idx]) {
                    carousel.scrollTo({
                        left: children[idx].offsetLeft - carousel.offsetLeft,
                        behavior: 'smooth',
                    });
                }
            });
        });
        // Scroll → highlight the nearest-snapped dot
        const updateActiveDot = function() {
            const scrollMid = carousel.scrollLeft + carousel.clientWidth / 2;
            let activeIdx = 0;
            let bestDist = Infinity;
            for (let i = 0; i < children.length; i++) {
                const childMid = children[i].offsetLeft - carousel.offsetLeft + children[i].offsetWidth / 2;
                const dist = Math.abs(childMid - scrollMid);
                if (dist < bestDist) {
                    bestDist = dist;
                    activeIdx = i;
                }
            }
            dots.forEach(function(d, i) {
                d.classList.toggle('active', i === activeIdx);
            });
        };
        carousel.addEventListener('scroll', updateActiveDot, { passive: true });
    }

    // Budget Health widget — "Set up a budget" / "View all" navigate to budgets page
    const budgetGoto = container.querySelector('#dashboard-goto-budgets');
    if (budgetGoto) {
        budgetGoto.addEventListener('click', (e) => {
            e.preventDefault();
            navigate('budgets');
        });
    }

    // Edit mode handlers
    if (dashboardEditMode) {
        // Done
        const doneBtn = container.querySelector('#dashboard-done-edit');
        if (doneBtn) {
            doneBtn.addEventListener('click', () => {
                dashboardEditMode = false;
                renderDashboard(container, store);
            });
        }
        // Reset
        const resetBtn = container.querySelector('#dashboard-reset-layout');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => {
                store.resetDashboardLayout();
                dashboardEditMode = false;
                renderDashboard(container, store);
            });
        }
        // Hide widget
        container.querySelectorAll('.widget-hide-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const widgetId = btn.dataset.hideId;
                const layout = store.getDashboardLayout();
                if (!layout.hidden.includes(widgetId)) {
                    layout.hidden.push(widgetId);
                }
                store.updateDashboardLayout(layout);
                renderDashboard(container, store);
            });
        });
        // Show (restore) widget
        container.querySelectorAll('.widget-show-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const widgetId = btn.dataset.showId;
                const layout = store.getDashboardLayout();
                layout.hidden = layout.hidden.filter(id => id !== widgetId);
                store.updateDashboardLayout(layout);
                renderDashboard(container, store);
            });
        });
        // Move up
        container.querySelectorAll('.widget-move-up').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const id = btn.dataset.moveId;
                const layout = store.getDashboardLayout();
                const visibleOrder = layout.order.filter(wid => !layout.hidden.includes(wid));
                const visIdx = visibleOrder.indexOf(id);
                if (visIdx <= 0) return;
                const fullIdx = layout.order.indexOf(id);
                const prevVisible = visibleOrder[visIdx - 1];
                const prevFullIdx = layout.order.indexOf(prevVisible);
                layout.order.splice(fullIdx, 1);
                layout.order.splice(prevFullIdx, 0, id);
                store.updateDashboardLayout(layout);
                renderDashboard(container, store);
            });
        });
        // Move down
        container.querySelectorAll('.widget-move-down').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const id = btn.dataset.moveId;
                const layout = store.getDashboardLayout();
                const visibleOrder = layout.order.filter(wid => !layout.hidden.includes(wid));
                const visIdx = visibleOrder.indexOf(id);
                if (visIdx >= visibleOrder.length - 1) return;
                const fullIdx = layout.order.indexOf(id);
                const nextVisible = visibleOrder[visIdx + 1];
                const nextFullIdx = layout.order.indexOf(nextVisible);
                layout.order.splice(fullIdx, 1);
                const insertIdx = nextFullIdx > fullIdx ? nextFullIdx : nextFullIdx + 1;
                layout.order.splice(insertIdx, 0, id);
                store.updateDashboardLayout(layout);
                renderDashboard(container, store);
            });
        });
        // Drag and drop
        setupDragAndDrop(container, store);
    }
}

// ─────────────────────────────────────────────
// DRAG AND DROP
// ─────────────────────────────────────────────

function setupDragAndDrop(container, store) {
    const widgetsContainer = container.querySelector('#dashboard-widgets-container');
    if (!widgetsContainer) return;

    let draggedId = null;

    widgetsContainer.querySelectorAll('.dashboard-widget-wrapper').forEach(widget => {
        widget.addEventListener('dragstart', (e) => {
            draggedId = widget.dataset.widgetId;
            widget.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            setTimeout(() => { widget.style.opacity = '0.4'; }, 0);
        });

        widget.addEventListener('dragend', () => {
            widget.classList.remove('dragging');
            widget.style.opacity = '';
            draggedId = null;
            widgetsContainer.querySelectorAll('.drag-over-top, .drag-over-bottom').forEach(el => {
                el.classList.remove('drag-over-top', 'drag-over-bottom');
            });
        });

        widget.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const targetId = widget.dataset.widgetId;
            if (targetId === draggedId) return;

            widgetsContainer.querySelectorAll('.drag-over-top, .drag-over-bottom').forEach(el => {
                el.classList.remove('drag-over-top', 'drag-over-bottom');
            });

            const rect = widget.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            if (e.clientY < midY) {
                widget.classList.add('drag-over-top');
            } else {
                widget.classList.add('drag-over-bottom');
            }
        });

        widget.addEventListener('dragleave', () => {
            widget.classList.remove('drag-over-top', 'drag-over-bottom');
        });

        widget.addEventListener('drop', (e) => {
            e.preventDefault();
            const targetId = widget.dataset.widgetId;
            if (targetId === draggedId || !draggedId) return;

            const layout = store.getDashboardLayout();
            const fromIdx = layout.order.indexOf(draggedId);
            const toIdx = layout.order.indexOf(targetId);
            if (fromIdx === -1 || toIdx === -1) return;

            // Remove dragged item
            layout.order.splice(fromIdx, 1);

            // Determine insert position
            const rect = widget.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            const newToIdx = layout.order.indexOf(targetId);
            const insertIdx = e.clientY < midY ? newToIdx : newToIdx + 1;
            layout.order.splice(insertIdx, 0, draggedId);

            store.updateDashboardLayout(layout);
            renderDashboard(container, store);
        });
    });
}

function getPaymentSourceBreakdown(bills, store, year, month) {
    const sources = {};
    bills.filter(b => !b.frozen && !b.excludeFromTotal && b.paymentSource).forEach(bill => {
        const src = bill.paymentSource;
        if (!sources[src]) sources[src] = { total: 0, paid: 0, count: 0 };
        sources[src].total += bill.amount;
        sources[src].count++;
        if (store.isBillPaid(bill.id, year, month)) {
            sources[src].paid += bill.amount;
        }
    });

    return Object.entries(sources).map(([name, data]) =>
        '<div style="background:var(--bg-secondary);padding:12px 14px;border-radius:var(--radius-sm);border:1px solid var(--border);">' +
        '<div style="font-size:12px;color:var(--text-muted);font-weight:600;margin-bottom:4px;">' + escapeHtml(name) + '</div>' +
        '<div style="font-size:18px;font-weight:700;">' + formatCurrency(data.total) + '</div>' +
        '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">' + data.count + ' bills &middot; ' + formatCurrency(data.paid) + ' paid</div></div>'
    ).join('');
}

// ─────────────────────────────────────────────
// FINANCIAL HEALTH SCORE
// ─────────────────────────────────────────────

function buildHealthScoreHtml(ctx) {
    const { store, userMonthlyIncome, totalBills, cashTotal, debts, bills,
            totalDebtBalance, userScore, accounts } = ctx;

    // Gather inputs for the score engine
    const monthlyDebtPayments = debts.reduce((s, d) => s + (d.minimumPayment || 0), 0);
    // Flag for the DTI engine when the user has debt balances recorded but
    // no minimum payments set — computing DTI without minimums would lie.
    const hasDebtsWithoutMinimumPayment = debts.some(d => (d.currentBalance || 0) > 0)
        && debts.every(d => !(d.minimumPayment > 0));

    // ── Mortgage-aware DTI ──
    // Housing = mortgage debt minimums + bills categorized as housing/rent.
    // Non-housing = all other debt minimums + bills categorized as
    // auto/student/personal/credit-card payments. Lenders treat these
    // on separate ratios (28% housing vs 36% total) — this gives users
    // with a large mortgage but otherwise low debt an accurate score.
    const mortgageMinimums = sumDebtMinimums(debts, { type: 'mortgage' });
    const nonMortgageMinimums = sumDebtMinimums(debts, { excludeType: 'mortgage' });
    // Annualize bills consistently with the rest of the app (treat one-time
    // / frozen / excluded bills as 0). Canonical helper in financial-service.
    const billMonthly = calculateBillMonthlyAmount;
    // Only count bills NOT already represented by a debt's minimumPayment.
    // PennyHelm's entity-linker attaches `linkedDebtId` when a bill mirrors
    // a debt — counting both the debt min AND the linked bill would double
    // the real payment (caught by redacted on 2026-04-19, where a
    // linked mortgage bill drove DTI to 86% vs. the correct ~44%).
    const housingBillMonthly = bills
        .filter(b => HOUSING_BILL_CATEGORIES.has(b.category) && !b.linkedDebtId)
        .reduce((s, b) => s + billMonthly(b), 0);
    const debtBillMonthly = bills
        .filter(b => DEBT_BILL_CATEGORIES.has(b.category) && !b.linkedDebtId)
        .reduce((s, b) => s + billMonthly(b), 0);
    const monthlyHousingPayment = mortgageMinimums + housingBillMonthly;
    const monthlyNonHousingDebt = nonMortgageMinimums + debtBillMonthly;

    const savingsBalance = accounts
        .filter(a => a.type === 'savings')
        .reduce((s, a) => s + (a.balance || 0), 0);
    // Taxable brokerage ONLY — retirement accounts don't count as liquid
    // reserves because the early-withdrawal penalty (10%) plus income tax
    // makes them a poor emergency backstop.
    const taxableInvestmentBalance = accounts
        .filter(a => a.type === 'investment')
        .reduce((s, a) => s + (a.balance || 0), 0);
    const billPaymentRate = store.getBillPaymentRate(3);
    const healthSettings = store.getHealthScoreSettings();
    const investmentHaircut = resolveInvestmentHaircut(healthSettings.riskTolerance);

    const result = calculateFinancialHealthScore({
        monthlyIncome: userMonthlyIncome,
        totalMonthlyBills: totalBills,
        totalDebtBalance: totalDebtBalance,
        monthlyDebtPayments: monthlyDebtPayments,
        monthlyHousingPayment: monthlyHousingPayment,
        monthlyNonHousingDebt: monthlyNonHousingDebt,
        hasDebtsWithoutMinimumPayment: hasDebtsWithoutMinimumPayment,
        cashTotal: cashTotal,
        savingsBalance: savingsBalance,
        billPaymentRate: billPaymentRate,
        creditScore: userScore,
        taxableInvestmentBalance: taxableInvestmentBalance,
        investmentHaircut: investmentHaircut,
    });

    const { score, grade, components, missingComponents, completeness } = result;

    // SVG circular gauge
    const radius = 58;
    const circumference = 2 * Math.PI * radius;
    const dashOffset = circumference - (score / 100) * circumference;

    var html = '<div class="card health-score-widget">';
    // The colored score ring + grade label below already communicate the
    // grade — dropping the header-corner emoji avoids it reading as an
    // error/alert icon when the grade is Needs Work or Critical.
    html += '<div class="flex-between mb-16"><h3>Financial Health Score</h3></div>';

    // ── Score Ring ──
    html += '<div style="display:flex;align-items:center;gap:24px;margin-bottom:20px;">';
    html += '<div class="health-score-ring" style="position:relative;width:140px;height:140px;flex-shrink:0;">';
    html += '<svg viewBox="0 0 140 140" width="140" height="140">';
    // Background track
    html += '<circle cx="70" cy="70" r="' + radius + '" fill="none" stroke="var(--bg-input)" stroke-width="10"/>';
    // Score arc
    html += '<circle cx="70" cy="70" r="' + radius + '" fill="none" stroke="' + grade.color + '" stroke-width="10" '
        + 'stroke-linecap="round" stroke-dasharray="' + circumference + '" '
        + 'stroke-dashoffset="' + dashOffset + '" '
        + 'transform="rotate(-90 70 70)" '
        + 'style="transition:stroke-dashoffset 1s ease-out;"/>';
    html += '</svg>';
    // Center number
    html += '<div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;">';
    html += '<div class="health-score-number" style="font-size:36px;font-weight:800;color:' + grade.color + ';line-height:1;">' + score + '</div>';
    html += '<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">out of 100</div>';
    html += '</div></div>';

    // ── Grade + Legend ──
    html += '<div style="flex:1;min-width:0;">';
    html += '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">';
    html += '<div style="font-size:18px;font-weight:700;color:' + grade.color + ';">' + grade.label + '</div>';
    if (completeness !== 'full') {
        const badgeLabel = completeness === 'insufficient' ? 'Not enough data' : 'Partial';
        const badgeColor = completeness === 'insufficient' ? 'var(--orange)' : 'var(--yellow)';
        html += '<span style="font-size:10px;font-weight:700;letter-spacing:0.3px;text-transform:uppercase;padding:2px 8px;border-radius:10px;background:' + badgeColor + '22;color:' + badgeColor + ';border:1px solid ' + badgeColor + '55;">' + badgeLabel + '</span>';
    }
    html += '</div>';
    html += '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:12px;">';
    if (completeness === 'insufficient') html += 'Add more data below — your score will become meaningful once 3+ components are filled in.';
    else if (score >= 90) html += 'Your finances are in outstanding shape. Keep it up!';
    else if (score >= 75) html += 'Solid financial health. A few areas to optimize.';
    else if (score >= 55) html += 'You\'re on the right track — focus on the weak spots below.';
    else if (score >= 35) html += 'Several areas need attention. Follow the tips below.';
    else html += 'Your finances need urgent attention. Start with the biggest gaps.';
    html += '</div>';

    // Score legend bar
    html += '<div style="display:flex;gap:2px;height:6px;border-radius:3px;overflow:hidden;margin-bottom:4px;">';
    html += '<div style="flex:1;background:var(--red);"></div>';
    html += '<div style="flex:1;background:var(--orange);"></div>';
    html += '<div style="flex:1;background:var(--yellow);"></div>';
    html += '<div style="flex:1;background:var(--accent);"></div>';
    html += '<div style="flex:1;background:var(--green);"></div></div>';
    html += '<div style="display:flex;justify-content:space-between;font-size:9px;color:var(--text-muted);">';
    html += '<span>0</span><span>35</span><span>55</span><span>75</span><span>100</span></div>';
    html += '</div></div>';

    // ── Missing Components (onboarding nudge) ──
    if (missingComponents && missingComponents.length > 0) {
        html += '<div style="background:var(--bg-secondary);padding:12px 14px;border-radius:var(--radius-sm);border:1px dashed var(--border);margin-bottom:12px;">';
        html += '<div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">';
        html += 'Add these to improve your score accuracy:';
        html += '</div>';
        html += '<div style="display:flex;flex-direction:column;gap:6px;">';
        missingComponents.forEach(function(m) {
            html += '<div style="display:flex;align-items:flex-start;gap:8px;font-size:11px;color:var(--text-secondary);">';
            html += '<span style="font-size:14px;opacity:0.5;">' + m.icon + '</span>';
            html += '<div><span style="font-weight:600;color:var(--text-primary);">' + m.name + '</span> — ' + m.tip + '</div>';
            html += '</div>';
        });
        html += '</div></div>';
    }

    // ── Component Breakdown ──
    html += '<div style="display:flex;flex-direction:column;gap:10px;">';
    components.forEach(function(c) {
        var barColor = c.score >= 80 ? 'var(--green)' : c.score >= 55 ? 'var(--accent)' : c.score >= 35 ? 'var(--yellow)' : 'var(--red)';
        html += '<div style="background:var(--bg-secondary);padding:12px 14px;border-radius:var(--radius-sm);border:1px solid var(--border);">';
        html += '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">';
        html += '<div class="flex-align-center gap-8">';
        html += '<span style="font-size:16px;">' + c.icon + '</span>';
        html += '<span style="font-size:13px;font-weight:600;">' + c.name + '</span></div>';
        html += '<div class="icon-label gap-6">';
        html += '<span style="font-size:14px;font-weight:700;color:' + barColor + ';">' + c.score + '</span>';
        html += '<span style="font-size:10px;color:var(--text-muted);font-weight:600;">' + Math.round(c.weight * 100) + '%</span></div></div>';
        // Progress bar
        html += '<div style="background:var(--bg-input);border-radius:4px;height:6px;overflow:hidden;margin-bottom:6px;">';
        html += '<div style="height:100%;width:' + c.score + '%;background:' + barColor + ';border-radius:4px;transition:width 0.6s ease-out;"></div></div>';
        // Tip
        html += '<div style="font-size:11px;color:var(--text-secondary);">' + c.tip + '</div>';
        html += '</div>';
    });
    html += '</div>';

    html += '</div>';
    return html;
}

// ─────────────────────────────────────────────
// BUDGET HEALTH
// ─────────────────────────────────────────────

function buildBudgetHealthHtml(store) {
    const budgets = store.getBudgets();
    if (!budgets || budgets.length === 0) {
        return `
            <div class="card mt-16">
                <h3 class="mb-16">📊 Budget Health</h3>
                <div style="text-align:center;padding:20px 10px;">
                    <p style="color:var(--text-secondary);margin:0 0 14px;font-size:13px;">
                        Set monthly limits per category and track spending automatically.
                    </p>
                    <button class="btn btn-secondary btn-sm" id="dashboard-goto-budgets">Set up a budget</button>
                </div>
            </div>
        `;
    }

    const statuses = store.getBudgetStatuses().filter(s => !s.notStarted);
    if (statuses.length === 0) {
        return `
            <div class="card mt-16">
                <h3 class="mb-16">📊 Budget Health</h3>
                <p style="color:var(--text-secondary);font-size:13px;margin:0;">
                    No budgets active in the current month yet. Check back once a budget's start month is reached.
                </p>
            </div>
        `;
    }

    const overCount = statuses.filter(s => s.remaining < -0.005).length;
    const warningCount = statuses.filter(s => s.remaining >= -0.005 && s.pctUsed >= 0.9).length;
    const okCount = statuses.length - overCount - warningCount;

    const totals = {
        spent: statuses.reduce((s, b) => s + b.spent, 0),
        available: statuses.reduce((s, b) => s + b.available, 0),
    };
    const remaining = totals.available - totals.spent;

    // Top 4 by pctUsed, desc
    const top = [...statuses]
        .sort((a, b) => (b.pctUsed || 0) - (a.pctUsed || 0))
        .slice(0, 4);

    const headlineColor = overCount > 0 ? 'var(--red)' : warningCount > 0 ? 'var(--orange)' : 'var(--green)';
    const headline = overCount > 0
        ? `${overCount} over budget`
        : warningCount > 0
            ? `${warningCount} near limit`
            : 'All on track';

    return `
        <div class="card mt-16">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
                <h3 style="margin:0;">📊 Budget Health</h3>
                <a href="#budgets" id="dashboard-goto-budgets" style="font-size:12px;color:var(--accent);text-decoration:none;">View all &rarr;</a>
            </div>
            <div style="display:flex;align-items:baseline;justify-content:space-between;margin-bottom:12px;">
                <div style="font-size:18px;font-weight:700;color:${headlineColor};">${headline}</div>
                <div style="font-size:13px;color:var(--text-secondary);">
                    ${formatCurrency(totals.spent)} / ${formatCurrency(totals.available)}
                    &middot; ${remaining >= 0 ? formatCurrency(remaining) + ' left' : formatCurrency(Math.abs(remaining)) + ' over'}
                </div>
            </div>
            <div style="display:flex;gap:6px;margin-bottom:14px;">
                ${okCount > 0 ? `<span class="tag-pill" style="background:${'rgba(34,197,94,0.15)'};color:var(--green);">${okCount} on track</span>` : ''}
                ${warningCount > 0 ? `<span class="tag-pill" style="background:rgba(249,115,22,0.15);color:var(--orange);">${warningCount} near limit</span>` : ''}
                ${overCount > 0 ? `<span class="tag-pill" style="background:rgba(239,68,68,0.15);color:var(--red);">${overCount} over</span>` : ''}
            </div>
            <div style="display:flex;flex-direction:column;gap:10px;">
                ${top.map(s => {
                    const allCats = getAllExpenseCategories(store);
                    const cat = allCats[s.category] || allCats['other'];
                    const label = s.tag ? `#${s.tag}` : cat.label;
                    const dotColor = s.tag ? 'var(--purple)' : cat.color;
                    const pct = Math.min(100, (s.pctUsed || 0) * 100);
                    const over = s.remaining < -0.005;
                    const almost = !over && s.pctUsed >= 0.9;
                    const barColor = over ? 'var(--red)' : almost ? 'var(--orange)' : 'var(--green)';
                    return `
                        <div>
                            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
                                <span style="font-weight:600;">
                                    <span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${dotColor};margin-right:6px;vertical-align:middle;"></span>
                                    ${escapeHtml(label)}
                                </span>
                                <span style="color:${over ? 'var(--red)' : 'var(--text-secondary)'};">
                                    ${s.unlimited ? `${formatCurrency(s.spent)} · no limit` : `${formatCurrency(s.spent)} / ${formatCurrency(s.available)}`}
                                </span>
                            </div>
                            <div style="height:6px;background:var(--bg-input);border-radius:3px;overflow:hidden;">
                                <div style="height:100%;width:${s.unlimited ? 100 : (isFinite(pct) ? pct : 100)}%;background:${s.unlimited ? 'var(--bg-card-hover)' : barColor};"></div>
                            </div>
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;
}

// ─────────────────────────────────────────────
// SMART INSIGHTS (Recurring Transaction Detection)
// ─────────────────────────────────────────────

function buildSmartInsightsHtml(ctx) {
    const { store, bills } = ctx;
    const expenses = store.getExpenses();
    const dismissed = store.getDismissedRecurringSuggestions();

    // Only show if there are Plaid expenses to analyze
    const plaidExpenses = expenses.filter(e => e.source === 'plaid');
    if (plaidExpenses.length < 4) {
        return '<div class="card smart-insights-widget">' +
            '<div class="flex-between mb-16"><h3>Smart Insights</h3>' +
            '<span style="font-size:18px;">💡</span></div>' +
            '<div style="text-align:center;padding:24px 16px;">' +
            '<div style="font-size:40px;margin-bottom:12px;">🔍</div>' +
            '<div style="font-size:14px;color:var(--text-secondary);margin-bottom:6px;">Not enough transaction data yet</div>' +
            '<div style="font-size:12px;color:var(--text-muted);max-width:320px;margin:0 auto;">Sync your bank transactions to get smart bill suggestions and spending alerts. Need at least a few transactions to detect patterns.</div>' +
            '</div></div>';
    }

    const { recurring, irregular } = detectRecurringTransactions(expenses, bills, dismissed);

    // If nothing to show, show an all-clear state
    if (recurring.length === 0 && irregular.length === 0) {
        return '<div class="card smart-insights-widget">' +
            '<div class="flex-between mb-16"><h3>Smart Insights</h3>' +
            '<span style="font-size:18px;">💡</span></div>' +
            '<div style="text-align:center;padding:24px 16px;">' +
            '<div style="font-size:40px;margin-bottom:12px;">✨</div>' +
            '<div style="font-size:14px;color:var(--green);font-weight:600;margin-bottom:6px;">All caught up!</div>' +
            '<div style="font-size:12px;color:var(--text-muted);max-width:320px;margin:0 auto;">No new recurring transactions detected. All your regular charges are being tracked as bills.</div>' +
            '</div></div>';
    }

    var html = '<div class="card smart-insights-widget">';
    html += '<div class="flex-between mb-16"><h3>Smart Insights</h3>';
    html += '<span style="font-size:18px;">💡</span></div>';

    // ── Recurring Suggestions ──
    if (recurring.length > 0) {
        html += '<div class="mb-16">';
        html += '<div style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:var(--accent);margin-bottom:10px;">';
        html += '🔄 Recurring Charges Detected (' + recurring.length + ')</div>';

        // Show top 5 suggestions
        recurring.slice(0, 5).forEach(function(r) {
            var confidenceColor = r.confidence >= 0.8 ? 'var(--green)' : r.confidence >= 0.6 ? 'var(--accent)' : 'var(--yellow)';
            var confidenceLabel = r.confidence >= 0.8 ? 'High' : r.confidence >= 0.6 ? 'Medium' : 'Low';
            var freqLabel = r.frequency === 'monthly' ? 'Monthly' : r.frequency === 'weekly' ? 'Weekly' :
                r.frequency === 'biweekly' ? 'Biweekly' : r.frequency === 'quarterly' ? 'Quarterly' :
                r.frequency === 'semi-annual' ? 'Semi-Annual' : r.frequency === 'yearly' ? 'Yearly' : r.frequency;

            html += '<div class="insight-suggestion" data-merchant-key="' + escapeHtml(r.merchantKey) + '" style="background:var(--bg-secondary);padding:14px;border-radius:var(--radius-sm);border:1px solid var(--border);margin-bottom:8px;">';

            // Header row
            html += '<div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px;">';
            html += '<div style="flex:1;min-width:0;">';
            html += '<div style="font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(r.merchantName) + '</div>';
            html += '<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">' + freqLabel + ' &middot; ' + r.occurrences + ' charges found</div></div>';
            html += '<div style="text-align:right;flex-shrink:0;margin-left:12px;">';
            html += '<div style="font-size:16px;font-weight:700;">' + formatCurrency(r.averageAmount) + '</div>';
            if (r.amountVariance > 0.05) {
                html += '<div style="font-size:10px;color:var(--text-muted);">varies</div>';
            }
            html += '</div></div>';

            // Confidence + info row
            html += '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">';
            html += '<div class="icon-label gap-6">';
            html += '<div style="width:6px;height:6px;border-radius:50%;background:' + confidenceColor + ';"></div>';
            html += '<span style="font-size:11px;color:var(--text-secondary);">' + confidenceLabel + ' confidence</span></div>';
            html += '<span style="font-size:11px;color:var(--text-muted);">~Day ' + r.estimatedDueDay + '</span></div>';

            // Action buttons
            html += '<div style="display:flex;gap:8px;">';
            html += '<button class="btn btn-primary btn-sm insight-add-bill" data-merchant-key="' + escapeHtml(r.merchantKey) + '" style="flex:1;font-size:12px;">+ Add as Bill</button>';
            html += '<button class="btn btn-sm insight-dismiss" data-merchant-key="' + escapeHtml(r.merchantKey) + '" style="font-size:12px;background:var(--bg-input);color:var(--text-secondary);border:1px solid var(--border);">Dismiss</button>';
            html += '</div></div>';
        });

        if (recurring.length > 5) {
            html += '<div style="font-size:11px;color:var(--text-muted);text-align:center;margin-top:4px;">+ ' + (recurring.length - 5) + ' more detected</div>';
        }
        html += '</div>';
    }

    // ── Irregular Charges ──
    if (irregular.length > 0) {
        html += '<div>';
        html += '<div style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:var(--orange);margin-bottom:10px;">';
        html += '⚠️ Unusual Charges (' + irregular.length + ')</div>';

        irregular.slice(0, 3).forEach(function(item) {
            var arrow = item.direction === 'higher' ? '↑' : '↓';
            var arrowColor = item.direction === 'higher' ? 'var(--red)' : 'var(--green)';

            html += '<div style="background:var(--bg-secondary);padding:12px 14px;border-radius:var(--radius-sm);border:1px solid var(--border);margin-bottom:8px;border-left:3px solid var(--orange);">';
            html += '<div style="display:flex;justify-content:space-between;align-items:center;">';
            html += '<div style="flex:1;min-width:0;">';
            html += '<div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(item.merchantName) + '</div>';
            html += '<div style="font-size:11px;color:var(--text-muted);">' + new Date(item.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + '</div></div>';
            html += '<div style="text-align:right;flex-shrink:0;margin-left:12px;">';
            html += '<div style="font-size:15px;font-weight:700;color:' + arrowColor + ';">' + arrow + ' ' + formatCurrency(item.amount) + '</div>';
            html += '<div style="font-size:10px;color:var(--text-muted);">usually ' + formatCurrency(item.expectedAmount) + '</div>';
            html += '</div></div>';
            html += '<div style="font-size:11px;color:var(--text-secondary);margin-top:6px;">' + formatCurrency(item.differenceAmount) + ' ' + item.direction + ' than normal (' + item.deviation + 'x deviation)</div>';
            html += '</div>';
        });
        html += '</div>';
    }

    html += '</div>';
    return html;
}

// ─────────────────────────────────────────────
// SAVINGS GOALS
// ─────────────────────────────────────────────

function renderSavingsGoals(store) {
    const goals = store.getSavingsGoals();

    if (goals.length === 0) {
        return '<div class="card mt-16">' +
            '<div class="flex-between mb-16"><h3>Savings Goals</h3>' +
            '<button class="btn btn-primary btn-sm" id="add-goal-btn">+ Add Goal</button></div>' +
            '<div style="text-align:center;padding:32px 16px;">' +
            '<div style="font-size:48px;margin-bottom:12px;">🎯</div>' +
            '<div style="font-size:14px;color:var(--text-secondary);margin-bottom:8px;">No savings goals yet</div>' +
            '<div style="font-size:12px;color:var(--text-muted);max-width:300px;margin:0 auto;">Set goals to track your progress toward financial milestones like an emergency fund, vacation, or home purchase.</div>' +
            '</div></div>';
    }

    const totalTarget = goals.reduce((s, g) => s + (g.targetAmount || 0), 0);
    const totalCurrent = goals.reduce((s, g) => s + (g.currentAmount || 0), 0);
    const overallProgress = totalTarget > 0 ? (totalCurrent / totalTarget * 100) : 0;

    var html = '<div class="card mt-16">';
    html += '<div class="flex-between mb-16"><h3>Savings Goals</h3>';
    html += '<button class="btn btn-primary btn-sm" id="add-goal-btn">+ Add Goal</button></div>';

    // Summary bar
    html += '<div style="background:var(--bg-secondary);padding:12px 16px;border-radius:var(--radius-sm);margin-bottom:16px;">';
    html += '<div class="flex-between mb-8">';
    html += '<span class="text-muted-sm">Overall Progress</span>';
    html += '<span style="font-size:13px;font-weight:600;">' + formatCurrency(totalCurrent) + ' of ' + formatCurrency(totalTarget) + '</span></div>';
    html += '<div style="background:var(--bg-input);border-radius:8px;height:8px;overflow:hidden;">';
    html += '<div style="height:100%;width:' + Math.min(100, overallProgress) + '%;background:' + (overallProgress >= 100 ? 'var(--green)' : 'var(--accent)') + ';border-radius:8px;transition:width 0.3s;"></div></div>';
    html += '<div style="font-size:11px;color:var(--text-muted);margin-top:4px;">' + overallProgress.toFixed(1) + '% complete</div></div>';

    // Individual goals
    html += '<div style="display:flex;flex-direction:column;gap:12px;">';
    goals.forEach(function(goal) {
        const progress = goal.targetAmount > 0 ? Math.min(100, (goal.currentAmount / goal.targetAmount) * 100) : 0;
        const remaining = Math.max(0, goal.targetAmount - goal.currentAmount);
        const categoryInfo = getGoalCategoryInfo(goal.category);
        const isComplete = progress >= 100;

        html += '<div class="goal-card" data-goal-id="' + goal.id + '" style="background:var(--bg-secondary);padding:16px;border-radius:var(--radius-sm);border:1px solid var(--border);cursor:pointer;transition:border-color 0.2s;">';
        html += '<div class="flex-between" style="margin-bottom:12px;"><div style="display:flex;align-items:center;gap:10px;">';
        html += '<div style="font-size:24px;">' + categoryInfo.icon + '</div><div>';
        html += '<div style="font-size:14px;font-weight:600;">' + escapeHtml(goal.name) + '</div>';
        html += '<div style="font-size:11px;color:var(--text-muted);">' + categoryInfo.label + '</div></div></div>';
        html += '<div style="text-align:right;">';
        html += '<div style="font-size:16px;font-weight:700;' + (isComplete ? 'color:var(--green);' : '') + '">' + formatCurrency(goal.currentAmount) + '</div>';
        html += '<div style="font-size:11px;color:var(--text-muted);">of ' + formatCurrency(goal.targetAmount) + '</div></div></div>';
        html += '<div style="background:var(--bg-input);border-radius:6px;height:8px;overflow:hidden;margin-bottom:8px;">';
        html += '<div style="height:100%;width:' + progress + '%;background:' + (isComplete ? 'var(--green)' : 'var(--accent)') + ';border-radius:6px;transition:width 0.3s;"></div></div>';
        html += '<div class="flex-between" style="font-size:11px;">';
        html += '<span style="color:var(--text-muted);">' + progress.toFixed(0) + '% complete</span>';
        if (isComplete) {
            html += '<span style="color:var(--green);font-weight:600;">Goal reached! 🎉</span>';
        } else {
            html += '<span style="color:var(--text-secondary);">' + formatCurrency(remaining) + ' to go</span>';
        }
        html += '</div>';
        if (goal.targetDate) {
            html += '<div style="font-size:10px;color:var(--text-muted);margin-top:6px;">Target: ' + new Date(goal.targetDate).toLocaleDateString('en-US', { month: 'short', year: 'numeric' }) + '</div>';
        }
        html += '</div>';
    });
    html += '</div>';
    html += '<div style="font-size:11px;color:var(--text-muted);margin-top:12px;text-align:center;">Click a goal to edit or delete</div>';
    html += '</div>';
    return html;
}

function setupSavingsGoalHandlers(container, store) {
    const addBtn = container.querySelector('#add-goal-btn');
    if (addBtn) {
        addBtn.addEventListener('click', () => openGoalModal(store, null));
    }

    container.querySelectorAll('.goal-card').forEach(card => {
        card.addEventListener('click', () => {
            const goalId = card.dataset.goalId;
            const goals = store.getSavingsGoals();
            const goal = goals.find(g => g.id === goalId);
            if (goal) {
                openGoalModal(store, goal);
            }
        });
    });
}

function setupSmartInsightsHandlers(container, store, ctx) {
    // "Add as Bill" buttons
    container.querySelectorAll('.insight-add-bill').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const merchantKey = btn.dataset.merchantKey;
            const expenses = store.getExpenses();
            const bills = store.getBills();
            const dismissed = store.getDismissedRecurringSuggestions();
            const { recurring } = detectRecurringTransactions(expenses, bills, dismissed);
            const match = recurring.find(r => r.merchantKey === merchantKey);
            if (!match) return;

            const suggestion = buildBillSuggestion(match);

            // Show confirmation modal with pre-filled data
            var html = '<div class="form-group"><label>Bill Name</label>';
            html += '<input type="text" class="form-input" id="insight-bill-name" value="' + escapeHtml(suggestion.name) + '"></div>';
            html += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">';
            html += '<div class="form-group"><label>Amount</label>';
            html += '<input type="number" class="form-input" id="insight-bill-amount" value="' + suggestion.amount + '" step="0.01"></div>';
            html += '<div class="form-group"><label>Frequency</label>';
            html += '<select class="form-input" id="insight-bill-freq">';
            ['weekly', 'biweekly', 'monthly', 'quarterly', 'semi-annual', 'yearly'].forEach(f => {
                html += '<option value="' + f + '"' + (f === suggestion.frequency ? ' selected' : '') + '>' +
                    f.charAt(0).toUpperCase() + f.slice(1) + '</option>';
            });
            html += '</select></div></div>';
            html += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">';
            html += '<div class="form-group"><label>Due Day of Month</label>';
            html += '<input type="number" class="form-input" id="insight-bill-dueday" value="' + suggestion.dueDay + '" min="1" max="31"></div>';
            // Category: dropdown of every existing category (incl. custom
            // ones) via datalist — still free-typeable for new categories.
            const allCats = getAllExpenseCategories(store);
            html += '<div class="form-group"><label>Category</label>';
            html += '<input type="text" class="form-input" id="insight-bill-category" list="insight-category-list" value="' + escapeHtml(suggestion.category) + '" placeholder="Pick or type a category">';
            html += '<datalist id="insight-category-list">';
            Object.entries(allCats).forEach(([key, cat]) => {
                html += '<option value="' + escapeHtml(key) + '">' + escapeHtml(cat.label || key) + '</option>';
            });
            html += '</datalist></div></div>';
            html += '<div style="background:var(--accent-bg);padding:10px 14px;border-radius:var(--radius-sm);font-size:12px;color:var(--accent);margin-top:8px;">';
            html += '💡 Detected from ' + match.occurrences + ' transactions over your recent history.</div>';
            html += '<label style="display:flex;align-items:center;gap:8px;font-size:12.5px;margin-top:12px;cursor:pointer;color:var(--text-secondary);">';
            html += '<input type="checkbox" id="insight-bill-make-rule" checked> ';
            html += 'Also create a rule so <strong>' + escapeHtml(suggestion.name) + '</strong> transactions always get this category (past ones too — your manual edits are left alone)';
            html += '</label>';
            html += '<div class="modal-actions">';
            html += '<button class="btn btn-secondary" id="insight-bill-cancel">Cancel</button>';
            html += '<button class="btn btn-primary" id="insight-bill-save">Add Bill</button>';
            html += '</div>';

            // openModal takes (title, contentHtml) — actions are part of the
            // content and bound below. (A third callback argument used to be
            // silently ignored here, which shipped this modal with no Add
            // button at all.)
            openModal('Add Detected Bill', html);

            document.getElementById('insight-bill-cancel').addEventListener('click', closeModal);
            document.getElementById('insight-bill-save').addEventListener('click', () => {
                const name = document.getElementById('insight-bill-name').value.trim();
                const amount = parseFloat(document.getElementById('insight-bill-amount').value);
                const frequency = document.getElementById('insight-bill-freq').value;
                const dueDay = parseInt(document.getElementById('insight-bill-dueday').value) || 1;
                const category = document.getElementById('insight-bill-category').value.trim();

                if (!name || isNaN(amount) || amount <= 0) {
                    showToast('Please enter a bill name and a positive amount.', 'error');
                    return;
                }

                store.addBill({
                    name, amount, frequency, dueDay, category,
                    // Blend this bill into the matching category budget —
                    // the budget engine matches expenseCategory
                    // case-insensitively.
                    expenseCategory: category || null,
                    autoPay: false, frozen: false,
                    notes: 'Auto-detected from transactions'
                });

                // Optionally create a categorization rule for this merchant
                // so future (and past) transactions land in the same
                // category. Appended at the lowest priority — it can never
                // override an existing, more specific rule — and the re-run
                // preserves manual edits (manualOverride).
                const makeRule = document.getElementById('insight-bill-make-rule');
                if (makeRule && makeRule.checked && category) {
                    const merchantNeedle = suggestion.name.trim();
                    const alreadyCovered = store.getRules().some(r => {
                        if (r.enabled === false || !r.actions || !r.actions.category) return false;
                        const conditions = (r.match && Array.isArray(r.match.conditions))
                            ? r.match.conditions
                            : (r.match && r.match.field ? [r.match] : []);
                        return conditions.some(c => c.field === 'name' && c.op === 'contains' &&
                            String(c.value).toLowerCase() === merchantNeedle.toLowerCase());
                    });
                    if (!alreadyCovered) {
                        try {
                            store.addRule({
                                name: merchantNeedle + ' → ' + category,
                                match: { mode: 'all', conditions: [{ field: 'name', op: 'contains', value: merchantNeedle }] },
                                actions: { category },
                            });
                            store.reapplyRulesToAllExpenses();
                        } catch (ruleErr) {
                            console.error('Could not create categorization rule:', ruleErr);
                        }
                    }
                }

                // Dismiss so it doesn't show again
                store.dismissRecurringSuggestion(merchantKey);
                closeModal();
                renderDashboard(container, store);
            });
        });
    });

    // "Dismiss" buttons
    container.querySelectorAll('.insight-dismiss').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const merchantKey = btn.dataset.merchantKey;
            store.dismissRecurringSuggestion(merchantKey);
            // Re-render to remove dismissed item
            renderDashboard(container, store);
        });
    });
}

function openGoalModal(store, existingGoal) {
    const isEdit = !!existingGoal;
    const title = isEdit ? 'Edit Savings Goal' : 'Add Savings Goal';

    var modalHtml = '<div class="form-group"><label>Goal Name</label>';
    modalHtml += '<input type="text" class="form-input" id="goal-name" placeholder="e.g., Emergency Fund" value="' + (isEdit ? escapeHtml(existingGoal.name) : '') + '"></div>';
    modalHtml += '<div class="form-group"><label>Category</label>';
    modalHtml += '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:8px;">';
    GOAL_CATEGORIES.forEach(function(cat) {
        var checked = (!isEdit && cat.value === 'other') || (isEdit && existingGoal.category === cat.value);
        var style = checked ? 'border-color:var(--accent);background:var(--accent-bg);' : '';
        modalHtml += '<label style="display:flex;flex-direction:column;align-items:center;padding:10px 8px;border:1px solid var(--border);border-radius:var(--radius-sm);cursor:pointer;text-align:center;' + style + '">';
        modalHtml += '<input type="radio" name="goal-category" value="' + cat.value + '"' + (checked ? ' checked' : '') + ' style="display:none;">';
        modalHtml += '<span style="font-size:20px;margin-bottom:4px;">' + cat.icon + '</span>';
        modalHtml += '<span style="font-size:10px;color:var(--text-secondary);">' + cat.label + '</span></label>';
    });
    modalHtml += '</div></div>';
    modalHtml += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">';
    modalHtml += '<div class="form-group"><label>Target Amount</label>';
    modalHtml += '<input type="number" class="form-input" id="goal-target" placeholder="10000" min="0" step="0.01" value="' + (isEdit ? existingGoal.targetAmount : '') + '"></div>';
    modalHtml += '<div class="form-group"><label>Current Amount</label>';
    modalHtml += '<input type="number" class="form-input" id="goal-current" placeholder="0" min="0" step="0.01" value="' + (isEdit ? existingGoal.currentAmount : '') + '"></div></div>';
    modalHtml += '<div class="form-group"><label>Target Date (optional)</label>';
    modalHtml += '<input type="month" class="form-input" id="goal-date" value="' + (isEdit && existingGoal.targetDate ? existingGoal.targetDate.slice(0, 7) : '') + '"></div>';
    modalHtml += '<div class="modal-actions">';
    if (isEdit) modalHtml += '<button class="btn btn-danger" id="modal-delete" style="margin-right:auto;">Delete</button>';
    modalHtml += '<button class="btn btn-secondary" id="modal-cancel">Cancel</button>';
    modalHtml += '<button class="btn btn-primary" id="modal-save">' + (isEdit ? 'Save Changes' : 'Add Goal') + '</button></div>';
    modalHtml += '<style>.form-group label:has(input[type="radio"]:checked){border-color:var(--accent)!important;background:var(--accent-bg);}</style>';

    openModal(title, modalHtml);

    document.querySelectorAll('input[name="goal-category"]').forEach(radio => {
        radio.addEventListener('change', () => {
            document.querySelectorAll('input[name="goal-category"]').forEach(r => {
                r.parentElement.style.borderColor = 'var(--border)';
                r.parentElement.style.background = 'transparent';
            });
            if (radio.checked) {
                radio.parentElement.style.borderColor = 'var(--accent)';
                radio.parentElement.style.background = 'var(--accent-bg)';
            }
        });
    });

    document.getElementById('modal-cancel').addEventListener('click', closeModal);

    document.getElementById('modal-save').addEventListener('click', () => {
        const name = document.getElementById('goal-name').value.trim();
        const category = document.querySelector('input[name="goal-category"]:checked')?.value || 'other';
        const targetAmount = parseFloat(document.getElementById('goal-target').value) || 0;
        const currentAmount = parseFloat(document.getElementById('goal-current').value) || 0;
        const targetDateInput = document.getElementById('goal-date').value;
        const targetDate = targetDateInput ? targetDateInput + '-01' : null;

        if (!name) { showToast('Please enter a goal name', 'error'); return; }
        if (targetAmount <= 0) { showToast('Please enter a target amount greater than 0', 'error'); return; }

        if (isEdit) {
            store.updateSavingsGoal(existingGoal.id, { name, category, targetAmount, currentAmount, targetDate });
        } else {
            store.addSavingsGoal({ name, category, targetAmount, currentAmount, targetDate });
        }

        closeModal();
        refreshPage();
    });

    const deleteBtn = document.getElementById('modal-delete');
    if (deleteBtn) {
        deleteBtn.addEventListener('click', async () => {
            if (await confirmModal({ title: 'Delete goal', message: `Delete "${existingGoal.name}"? This cannot be undone.`, confirmLabel: 'Delete', danger: true })) {
                store.deleteSavingsGoal(existingGoal.id);
                closeModal();
                refreshPage();
            }
        });
    }
}

// ─────────────────────────────────────────────
// REPORTS TAB
// ─────────────────────────────────────────────

function renderReportsTab(container, store) {
    var html = '<div class="page-header">';
    html += '<div><h2>Dashboard</h2>';
    html += '<div class="subtitle">' + new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) + '</div></div></div>';

    // Tab chips
    html += '<div class="filters" style="margin-bottom:20px;">';
    html += '<button class="filter-chip" data-tab="overview">Overview</button>';
    html += '<button class="filter-chip active" data-tab="reports">Reports</button>';
    html += '</div>';

    // Reports content
    html += '<div class="card mb-24">';
    html += '<h3 class="mb-16 flex-align-center gap-8">';
    html += '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>';
    html += 'PDF Reports</h3>';
    html += '<p style="font-size:13px;color:var(--text-secondary);margin-bottom:16px;">Generate printable PDF reports of your financial data. Each report opens in a print-ready view that you can save as PDF.</p>';
    html += '<div class="report-grid">';

    // PDF report cards
    var pdfReports = [
        { id: 'dashboard-summary', icon: '📊', title: 'Dashboard Summary', desc: 'Financial overview, monthly progress, spending by category, and pay period breakdown.' },
        { id: 'cashflow-report', icon: '🌊', title: 'Cashflow Report', desc: 'Income sources, expense categories, net cashflow, and savings rate — with actual spending when available.' },
        { id: 'income-report', icon: '💰', title: 'Income Report', desc: 'Pay schedule, other income sources, and total household income breakdown.' },
        { id: 'bills-report', icon: '📋', title: 'Bills & Expenses', desc: 'Complete bill listing, payment status, categories, and payment source breakdown.' },
        { id: 'debts-report', icon: '💳', title: 'Debt Summary', desc: 'All debts with balances, interest rates, minimum payments, and payoff strategy.' },
        { id: 'accounts-report', icon: '🏦', title: 'Accounts Summary', desc: 'All accounts with balances, net worth breakdown, and investment holdings.' },
        { id: 'goals-report', icon: '🎯', title: 'Savings Goals', desc: 'All savings goals with progress, target dates, and overall savings summary.' },
    ];
    pdfReports.forEach(function(r) {
        html += '<div class="report-card">';
        html += '<div style="font-size:32px;margin-bottom:8px;">' + r.icon + '</div>';
        html += '<div style="font-size:14px;font-weight:600;margin-bottom:4px;">' + r.title + '</div>';
        html += '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:12px;">' + r.desc + '</div>';
        html += '<button class="btn btn-primary btn-sm pdf-report-btn" data-report="' + r.id + '">';
        html += '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" style="margin-right:4px;vertical-align:middle;"><path d="M6 9l6 6 6-6"/></svg>';
        html += 'Generate PDF</button></div>';
    });
    html += '</div></div>';

    // CSV Export section
    html += '<div class="card mb-24">';
    html += '<h3 class="mb-16 flex-align-center gap-8">';
    html += '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
    html += 'CSV Data Exports</h3>';
    html += '<p style="font-size:13px;color:var(--text-secondary);margin-bottom:16px;">Export your financial data as CSV files for use in spreadsheets or for your accountant.</p>';
    html += '<div class="report-grid">';

    var csvExports = [
        { id: 'csv-bills', icon: '📋', title: 'Bills', desc: 'All bills with amounts, due dates, categories, frequencies, and payment sources.' },
        { id: 'csv-accounts', icon: '🏦', title: 'Accounts', desc: 'All accounts with types, balances, and linked debt information.' },
        { id: 'csv-debts', icon: '💳', title: 'Debts', desc: 'All debts with balances, interest rates, minimum payments, and linked accounts.' },
        { id: 'csv-income', icon: '💰', title: 'Income Sources', desc: 'Pay schedule and all other income sources with frequencies and amounts.' },
        { id: 'csv-expenses', icon: '🧾', title: 'Expenses', desc: 'All tracked expenses with dates, categories, vendors, and amounts.' },
        { id: 'csv-goals', icon: '🎯', title: 'Savings Goals', desc: 'All savings goals with targets, current progress, and categories.' },
        { id: 'csv-all', icon: '📦', title: 'Complete Data Export', desc: 'All financial data in a single multi-sheet ZIP file for comprehensive backup.' },
    ];
    csvExports.forEach(function(r) {
        html += '<div class="report-card">';
        html += '<div style="font-size:32px;margin-bottom:8px;">' + r.icon + '</div>';
        html += '<div style="font-size:14px;font-weight:600;margin-bottom:4px;">' + r.title + '</div>';
        html += '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:12px;">' + r.desc + '</div>';
        html += '<button class="btn btn-secondary btn-sm csv-export-btn" data-export="' + r.id + '">';
        html += '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" style="margin-right:4px;vertical-align:middle;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
        html += 'Download CSV</button></div>';
    });
    html += '</div></div>';

    container.innerHTML = html;

    // Tab switching
    container.querySelectorAll('.filters .filter-chip[data-tab]').forEach(function(chip) {
        chip.addEventListener('click', function() {
            var tab = chip.dataset.tab;
            activeDashboardTab = tab;
            if (tab === 'overview') {
                window.location.hash = 'dashboard';
            } else {
                window.location.hash = 'dashboard/' + tab;
            }
        });
    });

    // PDF report buttons
    container.querySelectorAll('.pdf-report-btn').forEach(function(btn) {
        btn.addEventListener('click', function() {
            var reportId = btn.dataset.report;
            generatePdfReport(store, reportId);
        });
    });

    // CSV export buttons
    container.querySelectorAll('.csv-export-btn').forEach(function(btn) {
        btn.addEventListener('click', function() {
            var exportId = btn.dataset.export;
            generateCsvExport(store, exportId);
        });
    });
}
