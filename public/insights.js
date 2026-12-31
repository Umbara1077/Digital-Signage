/* ===========================================================================
 * DVG Insights — management dashboard
 * ---------------------------------------------------------------------------
 * Reads the gelatoIntelligenceEvents log straight from Firestore and runs the
 * same analytics engine the Cloud Functions use (public/dvg/analytics.js is
 * generated from functions/analytics.js). Needs no Blaze plan, no Gemini and
 * no deployed functions.
 *
 * READ BUDGET: the event log is ~8k docs and grows every day, and the project
 * shares the Spark plan's 50k reads/day with the TV screens. So events are
 * cached in this browser's IndexedDB, trimmed to the fields the dashboard
 * needs, and each visit only fetches events newer than the newest one cached.
 * The first visit on a new browser reads the whole log once.
 * ========================================================================= */
(function (global) {
    'use strict';

    const A = global.DVGAnalytics;
    const W = global.DVGWeather;
    const SHOP = { lat: 39.7665, lon: -75.1443, timezone: 'America/New_York' };
    const CACHE_KEY = 'events-v2';   // v2 adds tv (total stock value)
    const PAGE = 1000;
    const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const HOURS = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22];

    const $ = id => document.getElementById(id);
    const r1 = n => Math.round((Number(n) || 0) * 10) / 10;
    const money = n => '$' + Math.round(Number(n) || 0).toLocaleString('en-US');
    const pct = n => Math.round((Number(n) || 0) * 100) + '%';
    const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    let rows = [];          // trimmed events, oldest first
    let latest = null;      // newest full event (case, totals, pricing)
    let weather = {};
    let rangeDays = 30;
    let started = false;
    const charts = {};

    /* ---------- IndexedDB cache ---------- */
    function idb() {
        return new Promise((res, rej) => {
            const req = indexedDB.open('dvg-insights', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('kv');
            req.onsuccess = () => res(req.result);
            req.onerror = () => rej(req.error);
        });
    }
    async function cacheGet(key) {
        try {
            const db = await idb();
            return await new Promise(res => {
                const r = db.transaction('kv').objectStore('kv').get(key);
                r.onsuccess = () => res(r.result || null);
                r.onerror = () => res(null);
            });
        } catch (e) { return null; }
    }
    async function cacheSet(key, val) {
        try {
            const db = await idb();
            db.transaction('kv', 'readwrite').objectStore('kv').put(val, key);
        } catch (e) { /* private window etc. — dashboard still works, just re-reads */ }
    }

    /* ---------- time helpers (shop-local) ---------- */
    const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: SHOP.timezone, hour: '2-digit', hour12: false, weekday: 'short'
    });
    function localParts(iso) {
        const p = {};
        for (const x of fmt.formatToParts(new Date(iso))) p[x.type] = x.value;
        return { hour: (+p.hour) % 24, wd: p.weekday };
    }
    function todayLocal() {
        return new Intl.DateTimeFormat('en-CA', { timeZone: SHOP.timezone }).format(new Date());
    }
    function addDays(date, n) {
        const d = new Date(date + 'T12:00:00Z');
        d.setUTCDate(d.getUTCDate() + n);
        return d.toISOString().slice(0, 10);
    }

    /* `at` is a Firestore Timestamp; normalise to an ISO string for storage. */
    function iso(at) {
        if (!at) return null;
        if (typeof at.toDate === 'function') return at.toDate().toISOString();
        const d = new Date(at);
        return isNaN(d) ? null : d.toISOString();
    }

    /* Keep only what the engine and the dashboard read. Expects e.at as ISO. */
    function trim(id, e) {
        const t = localParts(e.at);
        const meta = e.meta && e.meta.flavorName
            ? { kind: e.meta.kind, flavorName: e.meta.flavorName, amount: e.meta.amount } : null;
        return {
            id, date: e.date, at: e.at, type: e.type,
            text: e.movement ? null : e.text,
            movement: e.movement || null, meta,
            hour: t.hour, wd: t.wd,
            who: e.actor && (e.actor.name || e.actor.email) || null,
            tv: e.totals && e.totals.totalValue != null ? Number(e.totals.totalValue) : null
        };
    }
    function keepLatest(e) {
        if (e && e.case && (!latest || e.at > latest.at)) {
            latest = { at: e.at, case: e.case, totals: e.totals, pricing: e.pricing, lowPans: e.lowPans || [] };
        }
    }

    /* ---------- loading ---------- */
    async function load(status) {
        const cached = await cacheGet(CACHE_KEY);
        const byId = new Map();
        if (cached && Array.isArray(cached.rows)) {
            cached.rows.forEach(r => byId.set(r.id, r));
            latest = cached.latest || null;
        }
        let after = cached && cached.maxAt || '';     // ISO string of newest cached event
        let fetched = 0;
        for (;;) {
            let q = db.collection('gelatoIntelligenceEvents').orderBy('at');
            if (after) q = q.where('at', '>', firebase.firestore.Timestamp.fromDate(new Date(after)));
            const snap = await q.limit(PAGE).get();
            snap.forEach(d => {
                const e = Object.assign({}, d.data());
                e.at = iso(e.at);
                if (!e.at || !e.date) return;
                byId.set(d.id, trim(d.id, e));
                keepLatest(e);
                if (e.at > after) after = e.at;
            });
            fetched += snap.size;
            status(fetched ? `Downloading history… ${fetched.toLocaleString()} events` : 'Checking for new events…');
            if (snap.size < PAGE) break;
        }
        rows = Array.from(byId.values()).sort((a, b) => a.at < b.at ? -1 : 1);
        await cacheSet(CACHE_KEY, { rows, maxAt: after, latest, savedAt: new Date().toISOString() });
        return fetched;
    }

    async function loadWeather() {
        if (!rows.length || !W) return;
        try {
            weather = await W.fetchHistory(SHOP, rows[0].date, rows[rows.length - 1].date);
        } catch (e) { console.warn('weather unavailable', e); weather = {}; }
    }

    /* ---------- analysis ---------- */
    function inRange(r, from, to) { return r.date >= from && r.date <= to; }

    function analyse(from, to) {
        const evs = rows.filter(r => inRange(r, from, to));
        const stats = A.buildStats(evs, weather);

        /* weekday x hour: pans used, averaged over the number of that weekday
         * that had any service in the window */
        const heat = {}, wdDates = {}, byHour = {};
        let early = 0, total = 0;
        for (const r of evs) {
            const mv = A.readMovement(r);
            if (!mv || mv.kind !== 'used') continue;
            total += mv.amount;
            (wdDates[r.wd] = wdDates[r.wd] || new Set()).add(r.date);
            byHour[r.hour] = (byHour[r.hour] || 0) + mv.amount;
            if (r.hour < HOURS[0]) { early += mv.amount; continue; }
            const k = r.wd + '|' + Math.min(r.hour, HOURS[HOURS.length - 1]);
            heat[k] = (heat[k] || 0) + mv.amount;
        }
        const heatAvg = {};
        for (const k in heat) heatAvg[k] = heat[k] / wdDates[k.split('|')[0]].size;

        const who = {};
        evs.forEach(r => { if (r.who) who[r.who] = (who[r.who] || 0) + 1; });

        return { stats, heatAvg, byHour, earlyShare: total ? early / total : 0, who, eventCount: evs.length };
    }

    function monthly() {
        const days = A.buildDailyConsumption(rows).days;
        const m = {};
        for (const [date, d] of Object.entries(days)) {
            const k = date.slice(0, 7);
            const a = m[k] || (m[k] = { used: 0, wasted: 0, days: 0 });
            a.used += d.used; a.wasted += d.wasted; a.days++;
        }
        return Object.entries(m).sort((a, b) => a[0] < b[0] ? 1 : -1);
    }

    /* ---------- rendering ---------- */
    const C = { green: '#168f45', red: '#d93a3c', gold: '#c9a227', grid: '#ece7dc', text: '#4a463d' };

    function valuePerPan() {
        return (latest && latest.pricing && Number(latest.pricing.costPerPan)) || 300;
    }
    function makeCost() {
        try { return Number(localStorage.getItem('dvg-make-cost')) || 0; } catch (e) { return 0; }
    }
    function hourLabel(h) { return (h % 12 || 12) + (h < 12 ? ' am' : ' pm'); }
    function niceDate(d) {
        return new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    }

    function kpi(label, value, note) {
        return `<div class="card kpi"><div class="label">${esc(label)}</div><div class="value">${value}</div>` +
            `<div class="note">${note || ''}</div></div>`;
    }
    /* "▲ 12%" pill comparing with the previous period of the same length. */
    function delta(cur, prev, goodWhenUp) {
        if (prev == null || !isFinite(prev) || prev === 0) return '';
        const d = (cur - prev) / prev;
        if (Math.abs(d) < 0.005) return '<span class="pill up">same</span>';
        const up = d > 0;
        const good = goodWhenUp ? up : !up;
        return `<span class="pill ${good ? 'up' : 'down'}">${up ? '▲' : '▼'} ${Math.abs(Math.round(d * 100))}%</span>`;
    }

    function renderHero(cur) {
        const c = cur.stats.coverage;
        const span = rangeDays
            ? `the last ${rangeDays} days (${niceDate(cur.from)} – ${niceDate(cur.to)})`
            : `all time (since ${niceDate(rows[0].date)})`;
        const upd = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
        $('heroSub').textContent = `Showing ${span} · ${c.daysWithData} open days tracked` +
            (rangeDays ? ' · arrows compare with the period before' : '') + ` · updated ${upd}`;
    }

    function renderKpis(cur, prev) {
        const t = cur.stats.totals, pt = prev && prev.stats.totals;
        const vpp = valuePerPan(), mc = makeCost();
        const tot = latest && latest.totals;
        $('kpis').innerHTML = [
            kpi('Pans served', r1(t.pansUsed), `${delta(t.pansUsed, pt && pt.pansUsed, true)}${money(t.pansUsed * vpp)} at menu price`),
            kpi('Per open day', r1(t.avgPansPerOpenDay), `${delta(t.avgPansPerOpenDay, pt && pt.avgPansPerOpenDay, true)}pans served on average`),
            kpi('Thrown out', pct(t.wasteRate), `${delta(t.wasteRate, pt && pt.wasteRate, false)}${r1(t.pansWasted)} pans wasted`),
            kpi(mc ? 'Waste cost' : 'Waste (menu value)', money(t.pansWasted * (mc || vpp)),
                mc ? `at ${money(mc)} to make a pan` : '<a href="#money" style="color:var(--gold-dk)">Add your pan cost</a>'),
            kpi('Best seller', esc(cur.stats.topMovers[0] ? cur.stats.topMovers[0].name : '—'),
                cur.stats.topMovers[0] ? `${r1(cur.stats.topMovers[0].usedPans)} pans served` : ''),
            kpi('Stock on hand', tot ? money(tot.totalValue) : '—', tot ? `${r1(tot.totalPans)} pans · ${r1(tot.casePans)} in the case` : '')
        ].join('');
    }

    function renderCallouts(cur) {
        const s = cur.stats, out = [];
        const dow = s.byDayOfWeek;
        if (dow.length >= 2) {
            const hi = dow[0], lo = dow[dow.length - 1];
            out.push(['', '★', `<b>${hi.day}</b> is your busiest day — ${r1(hi.avgPansUsed)} pans, ${r1(hi.avgPansUsed / Math.max(lo.avgPansUsed, 0.1))}× a ${lo.day}. Staff up and batch extra.`]);
        }
        const peak = Object.entries(cur.byHour).filter(([h]) => +h >= HOURS[0]).sort((a, b) => b[1] - a[1])[0];
        if (peak) out.push(['', '◷', `The rush peaks around <b>${hourLabel(+peak[0])}</b>. Have the case full before evening.`]);
        if (s.topMovers[0]) out.push(['good', '✓', `<b>${esc(s.topMovers[0].name)}</b> is the top seller (${r1(s.topMovers[0].usedPans)} pans). Never let it run out.`]);
        s.worstWaste.filter(f => f.wastedPans >= 1 && f.wasteRate >= 0.25).slice(0, 3).forEach(f =>
            out.push(['bad', '!', `<b>${esc(f.name)}</b>: ${pct(f.wasteRate)} of its pans get thrown out (${r1(f.wastedPans)} pans ≈ ${money(f.wastedPans * (makeCost() || valuePerPan()))}). Make smaller batches.`]));
        if (s.deadStock.length) {
            out.push(['warn', '✕', `${s.deadStock.length} flavor${s.deadStock.length > 1 ? 's' : ''} sold nothing: ${s.deadStock.slice(0, 5).map(f => esc(f.name)).join(', ')}${s.deadStock.length > 5 ? ` and ${s.deadStock.length - 5} more` : ''}. Skip them next time.`]);
        }
        const inCase = new Set(((latest && latest.case) || []).map(c => c.name));
        const slow = s.slowMovers.filter(f => inCase.has(f.name)).slice(0, 3);
        if (slow.length) out.push(['warn', '↓', `Slow sellers in the case right now: ${slow.map(f => `<b>${esc(f.name)}</b>`).join(', ')}. Consider swapping them out.`]);
        $('callouts').innerHTML = out.map(([c, ic, h]) => `<div class="callout ${c}"><span class="ic" aria-hidden="true">${ic}</span><div>${h}</div></div>`).join('') ||
            '<div class="callout"><span class="ic">i</span><div>Not enough activity in this period yet.</div></div>';
    }

    Chart.defaults.color = C.text;
    Chart.defaults.borderColor = C.grid;
    Chart.defaults.font.family = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
    Chart.defaults.plugins.tooltip.backgroundColor = '#16140f';
    Chart.defaults.plugins.tooltip.padding = 10;
    Chart.defaults.plugins.tooltip.cornerRadius = 8;

    function chart(id, config) {
        if (charts[id]) charts[id].destroy();
        charts[id] = new Chart($(id), config);
    }
    function baseOpts(extra) {
        return Object.assign({
            responsive: true, maintainAspectRatio: false,
            scales: {
                x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkipPadding: 12 } },
                y: { beginAtZero: true, grid: { color: C.grid }, border: { display: false } }
            }
        }, extra);
    }

    function renderDow(cur) {
        const by = Object.fromEntries(cur.stats.byDayOfWeek.map(d => [d.day, d]));
        const top = cur.stats.byDayOfWeek[0] && cur.stats.byDayOfWeek[0].day;
        chart('dowChart', {
            type: 'bar',
            data: {
                labels: WD,
                datasets: [{
                    data: WD.map(d => by[d] ? by[d].avgPansUsed : 0),
                    backgroundColor: WD.map(d => d === top ? C.gold : C.green),
                    borderRadius: 4, borderSkipped: 'start', maxBarThickness: 46
                }]
            },
            options: baseOpts({
                plugins: {
                    legend: { display: false },
                    tooltip: { callbacks: { label: c => { const d = by[c.label]; return d ? [`${d.avgPansUsed} pans served / day`, `${d.avgPansWasted} thrown out / day`, `${d.daysObserved} days in sample`] : 'no data'; } } }
                }
            })
        });
    }

    function renderHeat(cur) {
        const max = Math.max(0.01, ...Object.values(cur.heatAvg));
        const steps = ['--heat-0', '--heat-1', '--heat-2', '--heat-3', '--heat-4', '--heat-5'];
        let html = `<div class="heat" style="--cols:${HOURS.length}"><div></div>`;
        HOURS.forEach(h => { html += `<div class="hl">${h % 12 || 12}${h < 12 ? 'a' : 'p'}</div>`; });
        WD.forEach(d => {
            html += `<div class="dl">${d}</div>`;
            HOURS.forEach(h => {
                const v = cur.heatAvg[d + '|' + h] || 0;
                const step = v <= 0 ? 0 : Math.min(5, 1 + Math.floor((v / max) * 4.999));
                html += `<div class="cell" tabindex="0" style="background:var(${steps[step]})" data-tip="${d} ${hourLabel(h)}${h === HOURS[HOURS.length - 1] ? '+' : ''}: ${r1(v)} pans on average"></div>`;
            });
        });
        html += '</div><div class="legend"><span>Quiet</span>' +
            steps.slice(1).map(s => `<i class="sw" style="background:var(${s})"></i>`).join('') + '<span>Busy</span></div>';
        $('heat').innerHTML = html;
        $('heatNote').textContent = 'Based on when staff logged each scoop, so it can trail the real rush a little.' +
            (cur.earlyShare > 0.05 ? ` ${pct(cur.earlyShare)} of usage was logged before 11 am (next-morning counts) and is left out.` : '');
    }

    function renderTrend(cur) {
        const s = cur.stats.dailySeries;
        const dense = s.length > 40;
        chart('trendChart', {
            type: 'line',
            data: {
                labels: s.map(d => niceDate(d.date)),
                datasets: [
                    { label: 'Served', data: s.map(d => d.used), borderColor: C.green, backgroundColor: C.green, borderWidth: 2, pointRadius: dense ? 0 : 3, pointHoverRadius: 5, tension: .25 },
                    { label: 'Thrown out', data: s.map(d => d.wasted), borderColor: C.red, backgroundColor: C.red, borderWidth: 2, borderDash: [5, 3], pointRadius: dense ? 0 : 3, pointHoverRadius: 5, tension: .25 }
                ]
            },
            options: baseOpts({
                interaction: { mode: 'index', intersect: false },
                plugins: {
                    legend: { display: false },
                    tooltip: { callbacks: {
                        title: items => { const d = s[items[0].dataIndex]; return niceDate(d.date) + (d.tempMaxF ? ` · high ${d.tempMaxF}°F` : ''); },
                        label: c => ` ${c.dataset.label}: ${c.parsed.y} pans`
                    } }
                }
            })
        });
    }

    let flavorSort = { key: 'usedPans', dir: -1 };
    let flavorAll = false;
    let lastCur = null;
    function renderFlavors(cur) {
        const board = A.flavorLeaderboard(A.buildDailyConsumption(rows.filter(r => inRange(r, cur.from, cur.to))).days);
        const q = ($('flavorSearch').value || '').trim().toLowerCase();
        const maxUsed = Math.max(1, ...board.map(f => f.usedPans));
        const cols = [
            ['name', 'Flavor', ''], ['usedPans', 'Served', ''], ['wastedPans', 'Wasted', ''], ['wasteRate', 'Waste', ''],
            ['pansPerActiveDay', 'Per day', 'opt'], ['activeDays', 'Days sold', 'opt'], ['lastSeen', 'Last sold', 'opt']
        ];
        const k = flavorSort.key, dir = flavorSort.dir;
        let list = board.filter(f => !q || f.name.toLowerCase().includes(q));
        list.sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * dir);
        const limit = flavorAll || q ? list.length : 15;
        $('flavorMore').hidden = list.length <= limit;
        $('flavorMore').textContent = `Show all ${list.length} flavors`;
        const tag = f => f.usedPans === 0 ? '<span class="tag bad">never sold</span>'
            : f.wasteRate >= 0.3 ? '<span class="tag bad">high waste</span>'
            : f.wasteRate >= 0.15 ? '<span class="tag warn">watch</span>' : '';
        $('flavorTable').innerHTML =
            '<thead><tr>' + cols.map(([key, l, cls]) => `<th class="sortable ${cls}" data-k="${key}">${l}${key === k ? (dir < 0 ? ' ▼' : ' ▲') : ''}</th>`).join('') + '</tr></thead><tbody>' +
            (list.slice(0, limit).map(f => `<tr><td class="name">${esc(f.name)}${tag(f)}</td>` +
                `<td><div class="bar-cell"><span class="mini-bar opt" style="width:${Math.max(2, Math.round(70 * f.usedPans / maxUsed))}px"></span>${r1(f.usedPans)}</div></td>` +
                `<td>${r1(f.wastedPans)}</td><td>${pct(f.wasteRate)}</td><td class="opt">${r1(f.pansPerActiveDay)}</td>` +
                `<td class="opt">${f.activeDays}</td><td class="opt">${f.lastSeen ? niceDate(f.lastSeen) : ''}</td></tr>`).join('')
                || `<tr><td colspan="7">No flavors match “${esc(q)}”.</td></tr>`) + '</tbody>';
        $('flavorTable').querySelectorAll('th').forEach(th => th.onclick = () => {
            const key = th.dataset.k;
            flavorSort = { key, dir: flavorSort.key === key ? -flavorSort.dir : (key === 'name' ? 1 : -1) };
            renderFlavors(cur);
        });
    }

    function renderDead(cur) {
        const d = cur.stats.deadStock;
        $('deadTable').innerHTML = d.length
            ? '<thead><tr><th>Flavor</th><th>Pans tossed</th><th>Last seen</th></tr></thead><tbody>' +
              d.map(f => `<tr><td class="name">${esc(f.name)}</td><td>${r1(f.wastedPans)}</td><td>${niceDate(f.lastSeen)}</td></tr>`).join('') + '</tbody>'
            : '<tbody><tr><td>Nothing in this period. Every flavor sold at least some.</td></tr></tbody>';
    }

    function renderWeather(cur) {
        const w = cur.stats.weather;
        const order = ['<60', '60-69', '70-79', '80-89', '90+'];
        const by = Object.fromEntries(w.byTempBand.map(b => [b.band, b]));
        const bands = order.filter(b => by[b]);
        chart('wxChart', {
            type: 'bar',
            data: { labels: bands.map(b => b + '°F'), datasets: [{ data: bands.map(b => by[b].avgPansUsed), backgroundColor: C.green, borderRadius: 4, borderSkipped: 'start', maxBarThickness: 46 }] },
            options: baseOpts({
                plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => { const b = by[bands[c.dataIndex]]; return `${b.avgPansUsed} pans / day over ${b.days} days`; } } } }
            })
        });
        const wet = Object.fromEntries((w.wetVsDry || []).map(x => [x.cond, x]));
        $('wxSub').textContent = `Average pans served by the day's high temperature · ${w.daysMatched} days`;
        $('wxNote').textContent = (w.reliable
            ? 'Hot days really do sell more in this period.'
            : 'Weather isn’t a reliable predictor yet — the day of the week matters much more.') +
            (wet.wet && wet.dry ? ` Rainy days: ${wet.wet.avgPansUsed} pans vs dry days: ${wet.dry.avgPansUsed}.` : '');
    }

    function renderMonths() {
        const vpp = valuePerPan();
        $('monthTable').innerHTML = '<thead><tr><th>Month</th><th>Served</th><th class="opt">Per day</th><th>Waste</th><th>Menu value</th></tr></thead><tbody>' +
            monthly().map(([k, m]) => {
                const label = new Date(k + '-15T12:00:00Z').toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
                const wr = (m.used + m.wasted) ? m.wasted / (m.used + m.wasted) : 0;
                return `<tr><td class="name">${label}</td><td>${r1(m.used)}</td><td class="opt">${r1(m.used / m.days)}</td>` +
                    `<td>${pct(wr)}</td><td>${money(m.used * vpp)}</td></tr>`;
            }).join('') + '</tbody>';
    }

    function renderMoney(cur) {
        const t = cur.stats.totals, vpp = valuePerPan(), mc = makeCost();
        const line = (a, b) => `<div><span>${a}</span><b>${b}</b></div>`;
        let html = line('Gelato served (menu value)', money(t.pansUsed * vpp)) +
            line('Thrown out (menu value)', money(t.pansWasted * vpp));
        if (mc) {
            html += line('Cost to make what sold', money(t.pansUsed * mc)) +
                line('Cost of what was thrown out', money(t.pansWasted * mc)) +
                line('Gross margin on gelato', money(t.pansUsed * (vpp - mc)));
        }
        const top = cur.stats.worstWaste.slice(0, 5);
        if (top.length) {
            html += `<div class="hd">Most money thrown out</div>` +
                top.map(f => line(esc(f.name), money(f.wastedPans * (mc || vpp)))).join('');
        }
        $('moneyList').innerHTML = html;
    }

    function renderCase() {
        if (!latest || !latest.case) { $('caseSub').textContent = 'No case snapshot yet.'; return; }
        const when = new Date(latest.at).toLocaleString('en-US', { timeZone: SHOP.timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        const t = latest.totals || {};
        $('caseSub').textContent = `As of ${when} · ${r1(t.casePans)} pans in the case, ${r1(t.shortPans)} in the freezer`;
        $('case').innerHTML = latest.case.slice().sort((a, b) => a.pan - b.pan).map(p => {
            const v = Number(p.active) || 0;
            return `<div class="pan ${v <= 0.3 ? 'low' : ''}"><small>Pan ${p.pan}${v <= 0.3 ? ' · running low' : ''}</small><b>${esc(p.name || 'Empty')}</b>` +
                `<div class="fill"><i style="width:${Math.round(Math.min(1, v) * 100)}%"></i></div><small>${Math.round(Math.min(1, v) * 100)}% full</small></div>`;
        }).join('');
    }


    /* ---------- extra insights ---------- */
    const WX_ICON = c => c == null ? '·' : c === 0 ? '☀️' : c <= 2 ? '🌤️' : c === 3 ? '☁️' : c <= 48 ? '🌫️'
        : c <= 67 || (c >= 80 && c <= 82) ? '🌧️' : c <= 77 || c === 85 || c === 86 ? '🌨️' : '⛈️';
    /* Any movement, not just consumption: production/intake comes back as kind "in". */
    function anyMove(r) {
        const m = r.movement || (r.meta && r.meta.flavorName ? { kind: r.meta.kind, flavor: r.meta.flavorName, amount: r.meta.amount } : null)
            || A.parseText(r.text);
        if (!m || !m.flavor) return null;
        const flavor = A.canonicalFlavor(m.flavor);
        const amount = Number(m.amount);
        if (!flavor || !isFinite(amount)) return null;
        return { kind: m.kind, flavor, amount, to: m.to || null };
    }

    function renderFacts(cur) {
        const s = cur.stats, ser = s.dailySeries;
        const out = [];
        const best = ser.slice().sort((a, b) => b.used - a.used)[0];
        if (best) out.push(['Record day', r1(best.used) + ' pans', niceDate(best.date) + (best.tempMaxF ? ' · ' + best.tempMaxF + '°F' : '')]);
        let we = 0, wd = 0, weDays = new Set(), wdDays = new Set(), eve = 0, tot = 0;
        for (const r of rows) {
            if (!inRange(r, cur.from, cur.to)) continue;
            const m = A.readMovement(r);
            if (!m || m.kind !== 'used') continue;
            tot += m.amount;
            if (r.hour >= 17) eve += m.amount;
            if (r.wd === 'Sat' || r.wd === 'Sun') { we += m.amount; weDays.add(r.date); } else { wd += m.amount; wdDays.add(r.date); }
        }
        if (weDays.size && wdDays.size) {
            const a = we / weDays.size, b = wd / wdDays.size;
            out.push(['Weekend vs weekday', r1(a) + ' vs ' + r1(b), 'pans per day · weekends ' + r1(a / Math.max(b, .1)) + '× busier']);
        }
        if (tot) out.push(['Evening share', pct(eve / tot), 'of gelato goes out after 5 pm']);
        out.push(['Flavors that sold', String(s.topMovers.length ? A.flavorLeaderboard(A.buildDailyConsumption(rows.filter(r => inRange(r, cur.from, cur.to))).days).filter(f => f.usedPans > 0).length : 0), 'different flavors moved']);
        const top5 = s.topMovers.slice(0, 5).reduce((a, f) => a + f.usedPans, 0);
        if (s.totals.pansUsed) out.push(['Top 5 flavors', pct(top5 / s.totals.pansUsed), 'of everything served']);
        const waste = s.worstWaste[0];
        if (waste) out.push(['Biggest waste', esc(waste.name), r1(waste.wastedPans) + ' pans thrown out']);
        const ser2 = ser.filter(d => d.used > 0);
        if (ser2.length) {
            const zero = ser.length - ser2.length;
            out.push(['Open days logged', String(ser.length), zero ? zero + ' with no gelato served' : 'all with sales']);
        }
        const fc = s.byDayOfWeek[s.byDayOfWeek.length - 1];
        if (fc) out.push(['Slowest day', fc.day, r1(fc.avgPansUsed) + ' pans on average']);
        $('facts').innerHTML = out.slice(0, 8).map(([k, v, n]) => '<div class="fact"><div class="k">' + k + '</div><div class="v">' + v + '</div><div class="n">' + n + '</div></div>').join('');
    }

    let forecastWx = null;
    async function loadForecast() {
        if (forecastWx || !W) return;
        try { forecastWx = await W.fetchForecast(SHOP, 7); } catch (e) { forecastWx = {}; }
    }
    function renderForecast() {
        const to = todayLocal();
        const base = analyse(addDays(to, -55), to).stats.byDayOfWeek;
        const by = Object.fromEntries(base.map(d => [d.day, d]));
        let html = '', total = 0, peak = null;
        const days = [];
        for (let i = 0; i < 7; i++) {
            const date = addDays(to, i);
            const wd = new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
            const exp = by[wd] ? by[wd].avgPansUsed : 0;
            total += exp;
            days.push({ date, wd, exp, w: forecastWx && forecastWx[date] });
            if (!peak || exp > peak.exp) peak = days[days.length - 1];
        }
        html = days.map((d, i) => '<div class="fday ' + (d === peak && d.exp > 0 ? 'peak' : '') + '">' +
            '<div class="d">' + (i === 0 ? 'Today' : d.wd) + '</div><div class="t">' + niceDate(d.date) + '</div>' +
            '<div class="wx">' + (d.w ? WX_ICON(d.w.code) : '·') + '</div>' +
            '<div class="t">' + (d.w ? d.w.tempMaxF + '° · ' + esc(d.w.label) : '—') + '</div>' +
            '<div class="p">' + (d.exp ? r1(d.exp) : '—') + '</div><div class="pl">' + (d.exp ? 'pans expected' : 'usually closed') + '</div></div>').join('');
        $('forecast').innerHTML = html;
        const wet = days.filter(d => d.w && d.w.precipIn > 0.05 && d.exp > 0).map(d => d.wd);
        $('forecastSum').innerHTML = 'Plan for about <b>' + r1(total) + ' pans</b> this week' +
            (peak && peak.exp ? ', with <b>' + peak.wd + '</b> the busiest (~' + r1(peak.exp) + ').' : '.') +
            (wet.length ? ' Rain is forecast ' + wet.join(', ') + '.' : '');
    }

    function renderRestock() {
        if (!latest || !latest.case) { $('restockTable').innerHTML = '<tbody><tr><td>No case snapshot yet.</td></tr></tbody>'; return; }
        const to = todayLocal();
        const board = A.flavorLeaderboard(A.buildDailyConsumption(rows.filter(r => inRange(r, addDays(to, -29), to))).days);
        const pace = Object.fromEntries(board.map(f => [f.name, f.pansPerActiveDay]));
        const list = latest.case.filter(p => p.name).map(p => {
            const left = Number(p.active) || 0;
            const per = pace[A.canonicalFlavor(p.name)] || 0;
            const days = per > 0 ? left / per : null;
            return { name: p.name, pan: p.pan, left, per, days };
        }).sort((a, b) => (a.days == null ? 999 : a.days) - (b.days == null ? 999 : b.days));
        const tag = d => d == null ? '<span class="tag">no recent sales</span>'
            : d < 1 ? '<span class="tag bad">refill today</span>'
            : d < 2 ? '<span class="tag warn">refill tomorrow</span>'
            : '<span class="tag good">ok</span>';
        $('restockTable').innerHTML = '<thead><tr><th>Flavor</th><th>Left in pan</th><th class="opt">Sells / day</th><th>Lasts about</th><th></th></tr></thead><tbody>' +
            list.map(p => '<tr><td class="name">' + esc(p.name) + ' <span class="opt" style="color:var(--muted);font-weight:600">· pan ' + p.pan + '</span></td>' +
                '<td>' + Math.round(Math.min(1, p.left) * 100) + '%</td><td class="opt">' + (p.per ? r1(p.per) : '—') + '</td>' +
                '<td>' + (p.days == null ? '—' : p.days < 1 ? '< 1 day' : r1(p.days) + ' days') + '</td><td>' + tag(p.days) + '</td></tr>').join('') + '</tbody>';
    }

    function renderProduction(cur) {
        const made = {}, served = {};
        let madeTot = 0;
        for (const r of rows) {
            if (!inRange(r, cur.from, cur.to)) continue;
            const m = anyMove(r);
            if (!m) continue;
            /* New stock into the freezers only. "Added X to Pan N" just moves a
             * pan from the freezer into the case and would double-count. */
            if (m.kind === 'in' && m.amount > 0 && m.to !== 'Case') { made[m.flavor] = (made[m.flavor] || 0) + m.amount; madeTot += m.amount; }
        }
        cur.stats.topMovers.forEach(f => { served[f.name] = f.usedPans; });
        A.flavorLeaderboard(A.buildDailyConsumption(rows.filter(r => inRange(r, cur.from, cur.to))).days).forEach(f => { served[f.name] = f.usedPans; });
        const t = cur.stats.totals;
        $('prodSub').textContent = r1(madeTot) + ' pans made · ' + r1(t.pansUsed) + ' served · ' + r1(t.pansWasted) + ' thrown out in this period';
        const list = Object.keys(made).map(n => ({ n, m: made[n], s: served[n] || 0 })).sort((a, b) => b.m - a.m).slice(0, 12);
        const verdict = x => x.s >= x.m * 0.8 ? '<span class="tag good">sells through</span>'
            : x.s >= x.m * 0.4 ? '<span class="tag warn">some left over</span>' : '<span class="tag bad">overmade</span>';
        $('prodTable').innerHTML = list.length
            ? '<thead><tr><th>Flavor</th><th>Made</th><th>Served</th><th></th></tr></thead><tbody>' +
              list.map(x => '<tr><td class="name">' + esc(x.n) + '</td><td>' + r1(x.m) + '</td><td>' + r1(x.s) + '</td><td>' + verdict(x) + '</td></tr>').join('') + '</tbody>'
            : '<tbody><tr><td>No production logged in this period.</td></tr></tbody>';
    }

    function renderStock(cur) {
        const byDay = {};
        for (const r of rows) {
            if (!inRange(r, cur.from, cur.to) || r.tv == null) continue;
            if (!byDay[r.date] || r.at > byDay[r.date].at) byDay[r.date] = r;
        }
        const ds = Object.keys(byDay).sort();
        chart('stockChart', {
            type: 'line',
            data: { labels: ds.map(niceDate), datasets: [{ data: ds.map(d => byDay[d].tv), borderColor: C.gold, backgroundColor: 'rgba(201,162,39,.12)', fill: true, borderWidth: 2, pointRadius: ds.length > 40 ? 0 : 3, tension: .25 }] },
            options: baseOpts({
                interaction: { mode: 'index', intersect: false },
                plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => ' ' + money(c.parsed.y) + ' on hand' } } },
                scales: { x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkipPadding: 12 } }, y: { beginAtZero: true, grid: { color: C.grid }, border: { display: false }, ticks: { callback: v => '$' + (v >= 1000 ? r1(v / 1000) + 'k' : v) } } }
            })
        });
    }

    function renderTeam(cur) {
        const who = {}, used = {};
        for (const r of rows) {
            if (!inRange(r, cur.from, cur.to) || !r.who) continue;
            who[r.who] = (who[r.who] || 0) + 1;
            const m = A.readMovement(r);
            if (m && m.kind === 'used') used[r.who] = (used[r.who] || 0) + m.amount;
        }
        const tot = Object.values(who).reduce((a, b) => a + b, 0);
        const list = Object.entries(who).sort((a, b) => b[1] - a[1]);
        $('teamTable').innerHTML = list.length
            ? '<thead><tr><th>Person</th><th>Moves logged</th><th>Share</th><th class="opt">Pans served logged</th></tr></thead><tbody>' +
              list.map(([n, c]) => '<tr><td class="name">' + esc(String(n).split('@')[0]) + '</td><td>' + c.toLocaleString() + '</td><td>' + pct(c / tot) + '</td><td class="opt">' + r1(used[n] || 0) + '</td></tr>').join('') + '</tbody>'
            : '<tbody><tr><td>No signed-in activity in this period (older entries were logged before sign-in tracking).</td></tr></tbody>';
    }

    function render() {
        if (!rows.length) { $('loadingText').textContent = 'No events have been logged yet.'; return; }
        const to = todayLocal();
        const from = rangeDays ? addDays(to, -(rangeDays - 1)) : rows[0].date;
        const cur = analyse(from, to);
        cur.from = from; cur.to = to;
        lastCur = cur;
        const prev = rangeDays ? analyse(addDays(from, -rangeDays), addDays(from, -1)) : null;
        const usePrev = prev && prev.stats.coverage.daysWithData ? prev : null;
        renderHero(cur);
        renderKpis(cur, usePrev);
        renderCallouts(cur);
        renderDow(cur);
        renderHeat(cur);
        renderTrend(cur);
        renderFlavors(cur);
        renderDead(cur);
        renderWeather(cur);
        renderMonths();
        renderMoney(cur);
        renderCase();
        renderFacts(cur);
        renderForecast();
        renderRestock();
        renderProduction(cur);
        renderStock(cur);
        renderTeam(cur);
        $('loading').hidden = true;
        $('app').hidden = false;
    }

    /* ---------- wiring ---------- */
    function wire() {
        try {
            const saved = Number(localStorage.getItem('dvg-range'));
            if ([0, 7, 30, 90].includes(saved) && localStorage.getItem('dvg-range') !== null) rangeDays = saved;
        } catch (e) { }
        const markRange = () => $('range').querySelectorAll('button').forEach(x => x.classList.toggle('on', +x.dataset.days === rangeDays));
        markRange();
        $('range').addEventListener('click', e => {
            const b = e.target.closest('button');
            if (!b) return;
            rangeDays = +b.dataset.days;
            try { localStorage.setItem('dvg-range', String(rangeDays)); } catch (err) { }
            flavorAll = false;
            markRange();
            render();
        });
        $('refresh').addEventListener('click', () => refresh());
        $('flavorSearch').addEventListener('input', () => lastCur && renderFlavors(lastCur));
        $('flavorMore').addEventListener('click', () => { flavorAll = true; lastCur && renderFlavors(lastCur); });

        const mc = $('makeCost');
        const saved = makeCost();
        if (saved) mc.value = saved;
        mc.addEventListener('change', () => {
            try { localStorage.setItem('dvg-make-cost', String(Math.max(0, Number(mc.value) || 0))); } catch (e) { }
            render();
        });

        /* tooltip for heatmap squares: hover on desktop, tap on phones */
        const tip = $('tip');
        const show = (el, x, y) => {
            tip.textContent = el.dataset.tip;
            tip.style.display = 'block';
            tip.style.left = Math.max(8, Math.min(x + 12, innerWidth - 250)) + 'px';
            tip.style.top = (y + 14) + 'px';
        };
        document.addEventListener('mousemove', e => {
            const t = e.target.closest && e.target.closest('[data-tip]');
            if (t) show(t, e.clientX, e.clientY); else tip.style.display = 'none';
        });
        document.addEventListener('click', e => {
            const t = e.target.closest && e.target.closest('[data-tip]');
            if (t) { const r = t.getBoundingClientRect(); show(t, r.left, r.bottom - 10); }
            else tip.style.display = 'none';
        });
        addEventListener('scroll', () => { tip.style.display = 'none'; }, { passive: true });

        /* highlight the section currently on screen in the jump bar */
        const links = Array.from($('jump').querySelectorAll('a'));
        if ('IntersectionObserver' in global) {
            const io = new IntersectionObserver(entries => {
                entries.forEach(en => {
                    if (!en.isIntersecting) return;
                    links.forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + en.target.id));
                });
            }, { rootMargin: '-45% 0px -50% 0px' });
            links.forEach(a => { const s = document.querySelector(a.getAttribute('href')); if (s) io.observe(s); });
        }
    }

    async function refresh() {
        const status = t => { $('status').textContent = t; if ($('app').hidden) $('loadingText').textContent = t; };
        try {
            status('Checking for new events…');
            const n = await load(status);
            if (!Object.keys(weather).length) await loadWeather();
            await loadForecast();
            render();
            const t = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
            status(`Updated ${t}${n ? ` · ${n} new` : ''}`);
        } catch (e) {
            console.error(e);
            status('Could not load data');
            if (!rows.length) $('loadingText').textContent = 'Could not load data. Check your connection and tap Refresh.';
        }
    }

    /* ---------- DVG Intelligence chat ----------
     * Same conversation as the panel on the Gelato page: both read and write
     * gelatoIntelligenceChat, and both call the dvgChat Cloud Function named in
     * gelatoSettings/intelligence.geminiEndpoint (Gemini on Vertex AI). */
    const chatCol = () => db.collection('gelatoIntelligenceChat');
    let aiSettings = { geminiReady: false, geminiEndpoint: '' };
    let aiBusy = false;
    let aiPending = null;   // the question being answered, shown until its reply lands
    let aiError = '';

    const SPARK = '<svg viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M12 2c.4 3.9 1.8 6.6 4 8 1.6 1 3.6 1.6 6 2-2.4.4-4.4 1-6 2-2.2 1.4-3.6 4.1-4 8-.4-3.9-1.8-6.6-4-8-1.6-1-3.6-1.6-6-2 2.4-.4 4.4-1 6-2 2.2-1.4 3.6-4.1 4-8z"/></svg>';
    const bubble = (role, inner, cls) => role === 'user'
        ? '<div class="msg you"><div class="bubble">' + inner + '</div></div>'
        : '<div class="msg ai ' + (cls || '') + '"><span class="av">' + SPARK + '</span><div class="bubble">' + inner + '</div></div>';

    function aiRender(docs) {
        const log = $('aiLog');
        let html = docs.map(m => bubble(m.role, esc(m.text))).join('');
        if (aiError) html += bubble('assistant', esc(aiError), 'err');
        if (aiPending) html += bubble('assistant', '<span class="dots"><i></i><i></i><i></i></span><span class="thinking-note">Thinking… the first question can take ~30s</span>');
        log.innerHTML = html;
        $('aiHello').hidden = !!html;
        log.scrollTop = log.scrollHeight;
    }

    let aiDocs = [];
    function aiListen() {
        db.collection('gelatoSettings').doc('intelligence').onSnapshot(d => {
            aiSettings = Object.assign({ geminiReady: false, geminiEndpoint: '' }, d.exists ? d.data() : {});
            const on = !!(aiSettings.geminiReady && aiSettings.geminiEndpoint);
            $('aiState').textContent = on ? 'Gemini on' : 'Off';
            $('aiState').classList.toggle('off', !on);
        });
        chatCol().orderBy('at', 'desc').limit(30).onSnapshot(snap => {
            /* Only recent turns: older ones are canned replies from before Gemini was switched on. */
            const since = addDays(todayLocal(), -2);
            aiDocs = snap.docs.map(d => d.data()).filter(m => !m.date || m.date >= since).reverse();
            aiRender(aiDocs);
        }, err => console.warn('chat history unavailable', err));
    }

    async function aiAsk(text) {
        text = String(text || '').trim();
        if (!text || aiBusy) return;
        if (!(aiSettings.geminiReady && aiSettings.geminiEndpoint)) {
            aiDocs = aiDocs.concat([{ role: 'user', text }, { role: 'assistant', text: 'DVG Intelligence is switched off right now (gelatoSettings → intelligence → geminiReady).' }]);
            aiRender(aiDocs);
            return;
        }
        aiBusy = true;
        aiError = '';
        aiPending = text;
        $('aiSend').disabled = true;
        $('aiInput').value = '';
        const stamp = firebase.firestore.FieldValue.serverTimestamp();
        const base = { date: todayLocal(), shopId: 'sewell-nj', source: 'insights' };
        try {
            await chatCol().add(Object.assign({ role: 'user', text, at: stamp }, base));
            aiRender(aiDocs);
            const user = firebase.auth().currentUser;
            const token = user ? await user.getIdToken() : null;
            const res = await fetch(aiSettings.geminiEndpoint, {
                method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
                body: JSON.stringify({ message: text, snapshot: latest || null })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.reply) throw new Error(data.error || ('HTTP ' + res.status));
            await chatCol().add(Object.assign({ role: 'assistant', text: String(data.reply), at: firebase.firestore.FieldValue.serverTimestamp(), model: data.model || null, geminiReady: true }, base));
        } catch (e) {
            console.error('DVG Intelligence', e);
            aiError = `Couldn't get an answer just now (${e.message || e}). Try again in a minute.`;
        } finally {
            aiPending = null;
            aiBusy = false;
            $('aiSend').disabled = false;
            aiRender(aiDocs);
        }
    }

    function aiWire() {
        $('aiForm').addEventListener('submit', e => { e.preventDefault(); aiAsk($('aiInput').value); });
        $('aiSuggest').addEventListener('click', e => {
            const b = e.target.closest('button');
            if (b) aiAsk(b.dataset.q || b.textContent);
        });
        aiListen();
    }

    global.DVGInsights = {
        start() {
            if (started) return;
            started = true;
            wire();
            aiWire();
            refresh();
        }
    };
})(window);
