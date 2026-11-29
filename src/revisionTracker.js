// 上方修正の追跡検証(紙の売買)。
//
// 毎営業日の夜に、その日に開示された「会社予想(営業利益)の上方修正」を記録し、
// 翌営業日の始値で買い、3・5・10営業日後の始値で売ったとして成績を積み上げる。
// 過去データで見つけた仮説(小幅な上方修正 / 場中開示の上方修正)が、これから出る新しいデータでも
// 成り立つかを確かめるのが目的。実際の売買は一切行わない。
//
// 設計:
//  - 状態(state)は1つのJSON。J-Quantsから取れる日付順に処理するだけなので、状態を失っても
//    START_DATE から再計算すれば同じ結果になる(再現可能)。
//  - 予想修正率の計算は earningsStudy.js の buildEvents と同じ規則(同じ決算期の直前の予想との差)。
//  - 買う日の様子(寄りがストップ高・流動性・株式分割)も記録し、集計では買えない日を除く。
//  - J-Quants へのアクセスは provider(calendar / fins / bars / master)を通すので、テストでは差し替えられる。
//
// state.bars には直近 keepDays 営業日の日足(調整済み始値・売買代金・フラグ)だけを持つ。

import { clusterMean, toIsoDate, toShortCode } from './earningsStudy.js';
import { FLAG } from './revisionStudy.js';

export const TFLAG = { ...FLAG, LIQ: 32, SPLIT: 64 };

export const TRACKER_DEFAULTS = {
  holds: [3, 5, 10],
  minVa: 50_000_000,
  vaWindow: 20,
  costPct: 0.3,
  keepDays: 34, // 流動性の20日 + 保有10日 + 余裕
  warmupDays: 400, // 開始日より前の何日分の財務を読んで「直前の予想」を作るか
  barsLookbackDays: 45, // 開始日より前の何日分の日足を読んで流動性の窓を作るか
  refetchDays: 2, // 遅れて開示される分を拾うため、直近何営業日の財務を毎回取り直すか
  saveEvery: 10,
};

// 検証時(2021-11〜2026-11)の超過リターン(%)。追跡結果の比較用の参考値
export const REFERENCE = {
  A: { 3: 0.5, 5: 0.63, 10: 0.66 },
  B: { 3: 0.64, 5: 0.84, 10: 0.92 },
  L: { 3: -0.18, 5: -0.21, 10: -0.42 },
};

export function newState(startDate) {
  return {
    version: 1,
    startDate,
    processedThrough: null,
    days: [], // 日足を取り込んだ営業日
    bars: [], // 直近 keepDays 営業日分
    forecast: {}, // "code|決算期末" -> 直近の営業利益予想
    seenFS: {}, // "code|期間種別|期末" -> 開示日(決算短信の重複除外)
    seenDisc: {}, // 直近の開示の重複除外
    candidates: [],
  };
}

// ---------------------------------------------------------------- 日付
export function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- 財務(開示)
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function growth(cur, prev) {
  if (cur === null || prev === null || prev === 0) return null;
  const g = (cur - prev) / Math.abs(prev);
  return Math.max(-5, Math.min(5, g));
}

function classify(docType) {
  const s = String(docType ?? '');
  if (/EarnForecastRevision/i.test(s)) return 'REV';
  if (/FinancialStatements/i.test(s)) return 'FS';
  return null;
}

function normalizeFin(r) {
  const cls = classify(r.DocType);
  if (!cls) return null;
  const date = toIsoDate(r.DiscDate);
  if (!date) return null;
  const docType = String(r.DocType ?? '');
  return {
    cls,
    code: toShortCode(r.Code),
    date,
    time: String(r.DiscTime ?? ''),
    docType,
    perType: String(r.CurPerType ?? ''),
    perEnd: toIsoDate(r.CurPerEn),
    fyEnd: toIsoDate(r.CurFYEn),
    nextFyEnd: toIsoDate(r.NxtFYEn),
    fop: num(r.FOP),
    nxfop: num(r.NxFOP ?? r.NxtFOP),
    consolidated: /Consolidated/i.test(docType) && !/NonConsolidated/i.test(docType),
  };
}

// その開示が示した「通期の営業利益予想」と、その決算期(earningsStudy.js の withForecast と同じ)
function forecastOf(it) {
  if (it.cls === 'FS' && it.perType === 'FY') return { fcOP: it.nxfop, fcFY: it.nextFyEnd };
  return { fcOP: it.fop, fcFY: it.fyEnd };
}

// 1営業日分の財務の行を処理する。emit=true のとき、修正率>0 の開示を候補として記録する。
// 戻り値: 新しく記録した候補の配列
export function processFins(state, rows, emit) {
  const fresh = [];
  const items = [];
  for (const r of rows) {
    const it = normalizeFin(r);
    if (!it) continue;
    const dk = `${it.code}|${it.date}|${it.time}|${it.docType}|${it.perType}|${it.perEnd}`;
    if (state.seenDisc[dk]) continue;
    state.seenDisc[dk] = it.date;
    items.push(it);
  }
  // 決算短信は(銘柄, 期間種別, 期末)ごとに最初の開示だけを使う(同じ日なら連結を優先)
  const fsBest = new Map();
  const picked = [];
  for (const it of items) {
    if (it.cls !== 'FS') {
      picked.push(it);
      continue;
    }
    const key = `${it.code}|${it.perType}|${it.perEnd}`;
    if (state.seenFS[key]) continue;
    const cur = fsBest.get(key);
    if (!cur || it.time < cur.time || (it.time === cur.time && it.consolidated && !cur.consolidated)) {
      fsBest.set(key, it);
    }
  }
  for (const [key, it] of fsBest) {
    state.seenFS[key] = it.date;
    picked.push(it);
  }
  picked.sort((a, b) => (a.date + a.time < b.date + b.time ? -1 : a.date + a.time > b.date + b.time ? 1 : 0));
  for (const it of picked) {
    const { fcOP, fcFY } = forecastOf(it);
    if (fcOP === null || !fcFY) continue;
    const fk = `${it.code}|${fcFY}`;
    const prev = state.forecast[fk] ?? null;
    const revOP = growth(fcOP, prev);
    state.forecast[fk] = fcOP;
    if (emit && revOP !== null && revOP > 0) {
      const c = {
        code: it.code,
        discDate: it.date,
        discTime: it.time,
        cls: it.cls,
        perType: it.perType,
        revOP,
        fcOP,
        prevFcOP: prev,
        entryDate: null,
        entryIdx: null,
        entry: null,
        results: {},
      };
      state.candidates.push(c);
      fresh.push(c);
    }
  }
  return fresh;
}

function pruneSeen(state, today) {
  const cutoff = addDays(today, -10);
  for (const [k, d] of Object.entries(state.seenDisc)) if (d < cutoff) delete state.seenDisc[k];
}

// ---------------------------------------------------------------- 日足
const nOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export function barFlags(r) {
  const O = nOrNull(r.O);
  const H = nOrNull(r.H);
  const L = nOrNull(r.L);
  const C = nOrNull(r.C);
  let f = 0;
  if (String(r.UL) === '1') f |= TFLAG.UL;
  if (String(r.LL) === '1') f |= TFLAG.LL;
  if (O !== null && H !== null && O === H) f |= TFLAG.OPEN_AT_HIGH;
  if (O !== null && L !== null && O === L) f |= TFLAG.OPEN_AT_LOW;
  if (O !== null && O === H && H === L && L === C) f |= TFLAG.LOCKED;
  const af = nOrNull(r.AdjFactor);
  if (af !== null && af !== 1) f |= TFLAG.SPLIT;
  return f;
}

const codeMaps = new WeakMap();
function codeMap(bar) {
  let m = codeMaps.get(bar);
  if (!m) {
    m = new Map();
    bar.codes.forEach((c, i) => m.set(c, i));
    codeMaps.set(bar, m);
  }
  return m;
}

export function ingestBars(state, date, rows, cfg) {
  // 流動性: この日より前の vaWindow 営業日の平均売買代金
  const prev = state.bars.slice(-cfg.vaWindow);
  const sum = new Map();
  const cnt = new Map();
  for (const b of prev) {
    for (let i = 0; i < b.codes.length; i++) {
      const v = b.va[i];
      if (v === null || !Number.isFinite(v)) continue;
      sum.set(b.codes[i], (sum.get(b.codes[i]) ?? 0) + v);
      cnt.set(b.codes[i], (cnt.get(b.codes[i]) ?? 0) + 1);
    }
  }
  const need = Math.ceil(cfg.vaWindow / 2);
  const bar = { date, codes: [], open: [], va: [], flags: [] };
  const seen = new Set();
  for (const r of rows) {
    const code = toShortCode(r.Code);
    if (seen.has(code)) continue;
    seen.add(code);
    const o = nOrNull(r.AdjO ?? r.O);
    const va = nOrNull(r.Va);
    let f = barFlags(r);
    const c = cnt.get(code) ?? 0;
    if (c >= need && sum.get(code) / c >= cfg.minVa) f |= TFLAG.LIQ;
    bar.codes.push(code);
    bar.open.push(o !== null && o > 0 ? o : null);
    bar.va.push(va);
    bar.flags.push(f);
  }
  state.bars.push(bar);
  state.days.push(date);
  while (state.bars.length > cfg.keepDays) state.bars.shift();
}

function barAt(state, idx) {
  const offset = state.days.length - state.bars.length;
  const k = idx - offset;
  return k >= 0 && k < state.bars.length ? state.bars[k] : null;
}

function marketMean(state, idxE, idxX, cache) {
  const key = `${idxE}|${idxX}`;
  if (cache.has(key)) return cache.get(key);
  const bE = barAt(state, idxE);
  const bX = barAt(state, idxX);
  let result = NaN;
  if (bE && bX) {
    const mids = [];
    for (let k = idxE + 1; k <= idxX; k++) {
      const b = barAt(state, k);
      if (!b) {
        mids.length = 0;
        mids.push(null);
        break;
      }
      mids.push(b);
    }
    if (!mids.includes(null)) {
      const mapX = codeMap(bX);
      const mapsMid = mids.map(codeMap);
      let s = 0;
      let n = 0;
      for (let i = 0; i < bE.codes.length; i++) {
        if (!(bE.flags[i] & TFLAG.LIQ)) continue;
        const o0 = bE.open[i];
        if (!(o0 > 0)) continue;
        const code = bE.codes[i];
        const j = mapX.get(code);
        if (j === undefined) continue;
        const o1 = bX.open[j];
        if (!(o1 > 0)) continue;
        let split = false;
        for (let q = 0; q < mids.length; q++) {
          const jj = mapsMid[q].get(code);
          if (jj !== undefined && mids[q].flags[jj] & TFLAG.SPLIT) {
            split = true;
            break;
          }
        }
        if (split) continue;
        s += o1 / o0 - 1;
        n++;
      }
      if (n >= 50) result = s / n;
    }
  }
  cache.set(key, result);
  return result;
}

// 候補の買う日・成績を、取り込み済みの日足から決める(何度呼んでも同じ結果)
export function refreshCandidates(state, cfg) {
  const last = state.days.length - 1;
  const cache = new Map();
  for (const c of state.candidates) {
    if (c.entryIdx === null) {
      // 開示日より後の最初の取り込み済み営業日 = 買う日
      let idx = -1;
      for (let i = 0; i <= last; i++) {
        if (state.days[i] > c.discDate) {
          idx = i;
          break;
        }
      }
      if (idx < 0) continue;
      const bar = barAt(state, idx);
      if (!bar) {
        c.entryIdx = idx;
        c.entryDate = state.days[idx];
        c.entry = { missing: true };
        continue;
      }
      c.entryIdx = idx;
      c.entryDate = state.days[idx];
      const i = codeMap(bar).get(c.code);
      c.entry =
        i === undefined || bar.open[i] === null
          ? { missing: true }
          : { open: bar.open[i], flags: bar.flags[i] & ~(TFLAG.LIQ | TFLAG.SPLIT), liquid: !!(bar.flags[i] & TFLAG.LIQ) };
    }
    for (const h of cfg.holds) {
      if (c.results[h] !== undefined) continue;
      const idxX = c.entryIdx + h;
      if (idxX > last) continue;
      if (!c.entry || c.entry.missing) {
        c.results[h] = { valid: false, reason: 'entry' };
        continue;
      }
      const bE = barAt(state, c.entryIdx);
      const bX = barAt(state, idxX);
      if (!bE || !bX) {
        c.results[h] = { valid: false, reason: 'window' };
        continue;
      }
      const j = codeMap(bX).get(c.code);
      const o1 = j === undefined ? null : bX.open[j];
      if (!(o1 > 0)) {
        c.results[h] = { valid: false, reason: 'exit' };
        continue;
      }
      let split = false;
      for (let k = c.entryIdx + 1; k <= idxX; k++) {
        const b = barAt(state, k);
        const jj = b ? codeMap(b).get(c.code) : undefined;
        if (jj !== undefined && b.flags[jj] & TFLAG.SPLIT) split = true;
      }
      if (split) {
        c.results[h] = { valid: false, reason: 'split' };
        continue;
      }
      const m = marketMean(state, c.entryIdx, idxX, cache);
      if (!Number.isFinite(m)) {
        c.results[h] = { valid: false, reason: 'market' };
        continue;
      }
      const ret = o1 / c.entry.open - 1;
      c.results[h] = { valid: true, exitDate: state.days[idxX], open1: o1, ret, mkt: m, ex: ret - m };
    }
  }
}

// ---------------------------------------------------------------- 進める
// 状態を、today までの未処理の営業日ぶん進める。
export async function advance({ state, provider, today, cfg, log = () => {}, save = () => {} }) {
  const o = { ...TRACKER_DEFAULTS, ...cfg };
  const warmStart = addDays(state.startDate, -o.warmupDays);
  const barsFrom = addDays(state.startDate, -o.barsLookbackDays);

  // 1) 遅れて開示された分を拾う(直近の処理済み営業日の財務を取り直す。重複は無視される)
  const recent = state.days.filter((d) => d >= state.startDate).slice(-o.refetchDays);
  for (const D of recent) {
    const rows = await provider.fins(D);
    const fresh = processFins(state, rows, true);
    if (fresh.length) log(`  遅れて開示された分を${fresh.length}件追加 (${D})`);
  }
  refreshCandidates(state, o);

  // 2) 未処理の営業日を順に処理する
  const from = state.processedThrough ? addDays(state.processedThrough, 1) : warmStart;
  const cal = from <= today ? await provider.calendar(from, today) : [];
  let processed = 0;
  let stoppedAt = null;
  for (const D of cal) {
    if (D < barsFrom) {
      // 開始日よりずっと前: 「直前の予想」を作るためだけに財務を読む
      processFins(state, await provider.fins(D), false);
      state.processedThrough = D;
    } else {
      const finRows = await provider.fins(D);
      processFins(state, finRows, D >= state.startDate);
      const barRows = await provider.bars(D);
      if (!barRows.length) {
        stoppedAt = D; // まだ日足が出ていない。次回この日からやり直す
        break;
      }
      ingestBars(state, D, barRows, o);
      refreshCandidates(state, o);
      state.processedThrough = D;
    }
    processed++;
    if (processed % o.saveEvery === 0) save(state);
  }
  pruneSeen(state, today);
  return { processed, stoppedAt, calendarDays: cal.length };
}

// ---------------------------------------------------------------- 集計
const isIntraday = (c) => {
  const t = String(c.discTime ?? '').slice(0, 5);
  return t >= '09:00' && t < '15:00';
};
const isSmall = (c) => c.revOP > 0 && c.revOP < 0.1;
const isLargeOff = (c) => c.revOP >= 0.1 && !isIntraday(c);

export const TRACK_GROUPS = [
  { key: 'A', label: 'A: 小幅な上方修正(0%超〜10%未満)', test: (c) => isSmall(c) },
  { key: 'B', label: 'B: 場中(09:00〜15:00)に開示された上方修正', test: (c) => isIntraday(c) },
  { key: 'C', label: 'C: AまたはB(=引け後の大きな修正を除く)', test: (c) => isSmall(c) || isIntraday(c) },
  { key: 'L', label: '(対照) 引け後などの+10%以上', test: (c) => isLargeOff(c) },
  { key: 'ALL', label: '(参考) 上方修正すべて', test: () => true },
];

// 買えた前提の候補: 流動性あり・寄りがストップ高でない・株式分割なし
export function buyable(c) {
  if (!c.entry || c.entry.missing || !c.entry.liquid) return false;
  const f = c.entry.flags;
  return !((f & TFLAG.UL) && (f & TFLAG.OPEN_AT_HIGH));
}

export function summarizeTracking(state, options = {}) {
  const o = { ...TRACKER_DEFAULTS, ...options };
  const cost = o.costPct / 100;
  const cands = state.candidates;
  const entered = cands.filter((c) => c.entry && !c.entry.missing);
  const counts = {
    total: cands.length,
    waitingEntry: cands.filter((c) => c.entryIdx === null).length,
    entered: entered.length,
    notLiquid: entered.filter((c) => !c.entry.liquid).length,
    limitUpOpen: entered.filter((c) => c.entry.liquid && (c.entry.flags & TFLAG.UL) && (c.entry.flags & TFLAG.OPEN_AT_HIGH)).length,
    buyable: entered.filter(buyable).length,
  };
  const groups = {};
  for (const g of TRACK_GROUPS) {
    groups[g.key] = { label: g.label, byHold: {} };
    for (const h of o.holds) {
      const rows = cands.filter((c) => g.test(c) && buyable(c));
      const done = rows.filter((c) => c.results[h] && c.results[h].valid);
      const pending = rows.filter((c) => c.results[h] === undefined).length;
      const cm = clusterMean(
        done.map((c) => c.results[h].ex),
        done.map((c) => c.entryDate),
      );
      const wins = done.filter((c) => c.results[h].ret - cost > 0).length;
      groups[g.key].byHold[h] = {
        n: done.length,
        pending,
        invalid: rows.filter((c) => c.results[h] && !c.results[h].valid).length,
        ex: cm,
        net: cm.mean - cost,
        winRate: done.length ? wins / done.length : NaN,
      };
    }
  }
  // 月別(C群・中間の保有日数)
  const midH = o.holds[Math.floor(o.holds.length / 2)];
  const monthly = {};
  for (const c of cands) {
    if (!TRACK_GROUPS[2].test(c) || !buyable(c)) continue;
    const r = c.results[midH];
    if (!r || !r.valid) continue;
    const m = c.entryDate.slice(0, 7);
    (monthly[m] ??= []).push(r.ex);
  }
  const monthlyRows = Object.keys(monthly)
    .sort()
    .map((m) => ({ month: m, n: monthly[m].length, mean: monthly[m].reduce((a, b) => a + b, 0) / monthly[m].length }));
  return { counts, groups, monthly: { hold: midH, rows: monthlyRows }, options: o };
}

// ---------------------------------------------------------------- 表示
const pct = (v, d = 2) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : 'n/a');
const ci = (r) => (r && r.n >= 2 && Number.isFinite(r.se) ? `${pct(r.mean)}[${pct(r.lo)},${pct(r.hi)}]` : r && r.n ? `${pct(r.mean)}[区間なし]` : 'n/a');

export function formatTrackingReport(state, summary) {
  const L = [];
  const o = summary.options;
  const c = summary.counts;
  L.push('=== 上方修正の追跡検証(紙の売買) ===');
  L.push(
    `開始 ${state.startDate} / 処理済み ${state.processedThrough ?? '-'} / 記録した上方修正 ${c.total}件(買う日待ち${c.waitingEntry}・買う日確定${c.entered}) / 買えた前提 ${c.buyable}件(流動性不足${c.notLiquid}・寄りがストップ高${c.limitUpOpen}を除外)`,
  );
  L.push(`買い=開示の翌営業日の始値、売り=h営業日後の始値。超過=同じ日の流動性ある全銘柄の平均との差。コスト${o.costPct}%。区間は同じ日に入る候補をまとめた95%区間`);
  L.push('');
  for (const g of TRACK_GROUPS) {
    L.push(`# ${summary.groups[g.key].label}`);
    for (const h of o.holds) {
      const r = summary.groups[g.key].byHold[h];
      const ref = REFERENCE[g.key]?.[h];
      L.push(
        `  ${h}日: 確定${r.n}件 超過${ci(r.ex)} コスト後${pct(r.net)} 勝率${Number.isFinite(r.winRate) ? (r.winRate * 100).toFixed(0) + '%' : 'n/a'} / 未確定${r.pending}件${ref !== undefined ? ` / 検証時の超過 ${ref >= 0 ? '+' : ''}${ref.toFixed(2)}%` : ''}`,
      );
    }
  }
  L.push('');
  L.push(`--- C群の月別(${summary.monthly.hold}日・買う日の月) ---`);
  if (!summary.monthly.rows.length) L.push('  まだ確定した件数がありません');
  for (const m of summary.monthly.rows) L.push(`  ${m.month}: ${pct(m.mean)} (n=${m.n})`);
  L.push('');
  L.push('見方の目安(提案): 各群の確定件数が200件を超えたころに、超過の95%区間が0を含まず検証時と同じ向きなら、仮説が新しいデータでも成り立っているとみなす。');
  L.push('区間が0をまたぐ・マイナスなら見送り。対照群(L)が検証どおりマイナス寄りかも合わせて見る。件数が少ないうちは結論を出さない。');
  L.push('注意: 紙の売買であり、実際の約定(寄りの気配・数量・スリッページ)は反映していません。投資の助言ではありません。');
  return L.join('\n');
}

// 次の営業日の寄りで買う候補(まだ買う日が来ていないもの)
export function formatTodayList(state, names = new Map(), cfg = {}) {
  const o = { ...TRACKER_DEFAULTS, ...cfg };
  const waiting = state.candidates.filter((c) => c.entryIdx === null);
  const L = [];
  const last = state.days[state.days.length - 1] ?? '-';
  L.push(`=== 次の営業日の寄りで買う候補(最新の日足 ${last} 時点・開示日が新しい順) ===`);
  if (!waiting.length) {
    L.push('  候補はありません');
    return L.join('\n');
  }
  const avgVa = (code) => {
    let s = 0;
    let n = 0;
    for (const b of state.bars.slice(-o.vaWindow)) {
      const i = codeMap(b).get(code);
      if (i !== undefined && b.va[i] !== null && Number.isFinite(b.va[i])) {
        s += b.va[i];
        n++;
      }
    }
    return n >= Math.ceil(o.vaWindow / 2) ? s / n : NaN;
  };
  waiting.sort((a, b) => (a.discDate + a.discTime < b.discDate + b.discTime ? 1 : -1));
  for (const c of waiting) {
    const va = avgVa(c.code);
    const tags = [];
    if (isSmall(c)) tags.push('A小幅');
    if (isIntraday(c)) tags.push('B場中');
    const verdict = isLargeOff(c) ? '見送り(検証で逆向き: 引け後の+10%以上)' : tags.join('+');
    const liq = !Number.isFinite(va) ? '流動性不明' : va >= o.minVa ? `売買代金${(va / 1e6).toFixed(0)}百万円` : `流動性不足(${(va / 1e6).toFixed(0)}百万円)`;
    L.push(
      `  ${c.code} ${names.get(c.code) ?? ''} 開示${c.discDate} ${c.discTime.slice(0, 5)} 修正率${pct(c.revOP, 1)}(${c.prevFcOP}→${c.fcOP}) ${liq} → ${verdict}`,
    );
  }
  L.push('');
  L.push('寄り付きがストップ高の気配なら、買えない可能性が高いので対象外(検証でも除外)。');
  return L.join('\n');
}

export function candidatesCsv(state, names = new Map(), holds = TRACKER_DEFAULTS.holds) {
  const head = ['code', 'name', 'discDate', 'discTime', 'cls', 'revOP', 'prevFcOP', 'fcOP', 'entryDate', 'entryOpen', 'liquid', 'limitUpOpen'];
  for (const h of holds) head.push(`ret${h}`, `mkt${h}`, `ex${h}`);
  const rows = [head.join(',')];
  for (const c of state.candidates) {
    const e = c.entry && !c.entry.missing ? c.entry : null;
    const base = [
      c.code,
      `"${(names.get(c.code) ?? '').replace(/"/g, '""')}"`,
      c.discDate,
      c.discTime,
      c.cls,
      c.revOP.toFixed(4),
      c.prevFcOP ?? '',
      c.fcOP ?? '',
      c.entryDate ?? '',
      e ? e.open : '',
      e ? (e.liquid ? 1 : 0) : '',
      e ? ((e.flags & TFLAG.UL) && (e.flags & TFLAG.OPEN_AT_HIGH) ? 1 : 0) : '',
    ];
    for (const h of holds) {
      const r = c.results[h];
      if (r && r.valid) base.push(r.ret.toFixed(5), r.mkt.toFixed(5), r.ex.toFixed(5));
      else base.push('', '', '');
    }
    rows.push(base.join(','));
  }
  return rows.join('\n');
}
