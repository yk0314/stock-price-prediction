import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEvents } from '../src/earningsStudy.js';
import {
  addDays,
  advance,
  buyable,
  candidatesCsv,
  formatTodayList,
  formatTrackingReport,
  newState,
  processFins,
  summarizeTracking,
  TFLAG,
} from '../src/revisionTracker.js';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(r) {
  return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
}
function weekdays(startIso, endIso) {
  const out = [];
  for (let d = startIso; d <= endIso; d = addDays(d, 1)) {
    const w = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (w !== 0 && w !== 6) out.push(d);
  }
  return out;
}

test('日付の加算', () => {
  assert.equal(addDays('2026-11-30', 1), '2026-12-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('予想修正率: 追跡の逐次計算は buildEvents と同じ結果になる', () => {
  const mk = (code, date, time, docType, perType, perEnd, fyEnd, nxtFyEnd, extra) => ({
    Code: `${code}0`,
    DiscDate: date,
    DiscTime: time,
    DocType: docType,
    CurPerType: perType,
    CurPerEn: perEnd,
    CurFYEn: fyEnd,
    NxtFYEn: nxtFyEnd,
    ...extra,
  });
  const FS = 'FinancialStatements_Consolidated_JP';
  const rows = [];
  for (const code of ['1111', '2222', '3333']) {
    const k = Number(code[0]);
    rows.push(mk(code, '2025-05-10', '15:00:00', `FY${FS}`, 'FY', '2025-03-31', '2025-03-31', '2026-03-31', { OP: '100', NxFOP: String(100 + 10 * k) }));
    rows.push(mk(code, '2025-08-08', '15:00:00', `1Q${FS}`, '1Q', '2025-06-30', '2026-03-31', '2027-03-31', { OP: '30', FOP: String(100 + 10 * k + 5) }));
    rows.push(mk(code, '2025-10-20', '13:30:00', 'EarnForecastRevision', '2Q', '2025-09-30', '2026-03-31', '2027-03-31', { FOP: String(100 + 10 * k + 25) }));
    rows.push(mk(code, '2025-11-05', '15:00:00', `2Q${FS}`, '2Q', '2025-09-30', '2026-03-31', '2027-03-31', { OP: '60', FOP: String(100 + 10 * k + 25) })); // 据え置き(0%)
    rows.push(mk(code, '2025-11-05', '15:00:00', `2Q${FS.replace('Consolidated', 'NonConsolidated')}`, '2Q', '2025-09-30', '2026-03-31', '2027-03-31', { OP: '55', FOP: '1' })); // 単体は無視される
    rows.push(mk(code, '2026-02-04', '14:00:00', `3Q${FS}`, '3Q', '2025-12-31', '2026-03-31', '2027-03-31', { OP: '90', FOP: String(100 + 10 * k + 15) })); // 下方
    rows.push(mk(code, '2026-05-12', '15:00:00', `FY${FS}`, 'FY', '2026-03-31', '2026-03-31', '2027-03-31', { OP: '120', NxFOP: '130' })); // 新しい決算期の最初の予想
    rows.push(mk(code, '2026-07-30', '10:30:00', 'EarnForecastRevision', '1Q', '2026-06-30', '2027-03-31', '2028-03-31', { FOP: '143' })); // +10%
  }
  rows.push(mk('1111', '2026-08-05', '15:00:00', 'DividendForecastRevision', 'FY', '2026-03-31', '2027-03-31', '2028-03-31', { FOP: '999' })); // 対象外
  const ev = buildEvents(rows).filter((e) => e.signals.revOP !== null && e.signals.revOP > 0);

  const st = newState('2025-01-01');
  const dates = [...new Set(rows.map((r) => r.DiscDate))].sort();
  const cands = [];
  for (const d of dates) cands.push(...processFins(st, rows.filter((r) => r.DiscDate === d), true));

  const key = (code, date, v) => `${code}|${date}|${v.toFixed(9)}`;
  const a = ev.map((e) => key(e.code, e.date, e.signals.revOP)).sort();
  const b = cands.map((c) => key(c.code, c.discDate, c.revOP)).sort();
  assert.deepEqual(b, a);
  assert.ok(a.length >= 6, `events ${a.length}`);
});

test('同じ開示を2回処理しても候補は増えない', () => {
  const st = newState('2026-01-01');
  const rows = [
    { Code: '12340', DiscDate: '2026-02-01', DiscTime: '13:00:00', DocType: 'EarnForecastRevision', CurPerType: '2Q', CurPerEn: '2025-09-30', CurFYEn: '2026-03-31', NxtFYEn: '2027-03-31', FOP: '100' },
    { Code: '12340', DiscDate: '2026-02-10', DiscTime: '13:00:00', DocType: 'EarnForecastRevision', CurPerType: '2Q', CurPerEn: '2025-09-30', CurFYEn: '2026-03-31', NxtFYEn: '2027-03-31', FOP: '105' },
  ];
  assert.equal(processFins(st, [rows[0]], true).length, 0); // 最初の予想は比べる相手がない
  assert.equal(processFins(st, [rows[1]], true).length, 1);
  assert.equal(processFins(st, [rows[1]], true).length, 0);
  assert.equal(st.candidates.length, 1);
  assert.ok(Math.abs(st.candidates[0].revOP - 0.05) < 1e-12);
});

// ---- 合成の市場で、取り込みから成績の確定までを通しで確認する --------------------------------
function makeWorld(seed = 5) {
  const r = rng(seed);
  const all = weekdays('2025-01-01', '2026-12-31');
  const marketDays = weekdays('2026-01-05', '2026-08-28');
  const START = '2026-04-27';
  const S = 260;
  const codes = Array.from({ length: S }, (_, s) => String(4000 + s));
  const T = marketDays.length;
  const startIdx = marketDays.indexOf(START);
  const open = codes.map(() => new Float64Array(T));
  const shock = codes.map(() => Float64Array.from({ length: T }, () => 0.012 * gauss(r)));
  const finsByDate = new Map();
  const add = (d, row) => finsByDate.set(d, [...(finsByDate.get(d) ?? []), row]);
  const plan = []; // 設計した上方修正
  codes.forEach((code, s) => {
    // 開始日より前に最初の予想(基準)
    add(marketDays[20], { Code: `${code}0`, DiscDate: marketDays[20], DiscTime: '15:00:00', DocType: 'EarnForecastRevision', CurPerType: '2Q', CurPerEn: '2025-09-30', CurFYEn: '2027-03-31', NxtFYEn: '2028-03-31', FOP: '100' });
    const u = r();
    const dIdx = startIdx + 3 + Math.floor(r() * 40);
    const kind = u < 0.3 ? 'small' : u < 0.55 ? 'largeOff' : u < 0.7 ? 'largeIntraday' : u < 0.8 ? 'down' : 'none';
    if (kind === 'none') return;
    const g = kind === 'small' ? 0.02 + r() * 0.06 : kind === 'down' ? -0.1 : 0.2 + r() * 0.3;
    const time = kind === 'largeIntraday' || (kind === 'small' && r() < 0.5) ? '13:30:00' : '15:00:00';
    add(marketDays[dIdx], { Code: `${code}0`, DiscDate: marketDays[dIdx], DiscTime: time, DocType: 'EarnForecastRevision', CurPerType: '2Q', CurPerEn: '2025-09-30', CurFYEn: '2027-03-31', NxtFYEn: '2028-03-31', FOP: String(100 * (1 + g)) });
    plan.push({ s, code, kind, dIdx, g, time });
    // 小幅な修正だけ、買い値より後に上がる
    if (kind === 'small') for (let t = dIdx + 1; t < dIdx + 6; t++) if (t + 1 < T) shock[s][t + 1] += 0.004;
  });
  // 寄りがストップ高(買えない)にする銘柄: 小幅の一部。買う日の始値を大きく切り上げる
  const stuck = new Set();
  for (const p of plan) {
    if (p.kind === 'small' && r() < 0.25) {
      stuck.add(p.code);
      shock[p.s][p.dIdx + 1] += 0.04;
      for (let t = p.dIdx + 1; t < p.dIdx + 6; t++) shock[p.s][t + 1] += 0.02;
    }
  }
  codes.forEach((code, s) => {
    let p = 1000;
    for (let t = 0; t < T; t++) {
      p *= Math.exp(shock[s][t]);
      open[s][t] = p;
    }
  });
  const provider = {
    calls: { bars: 0, fins: 0 },
    async calendar(from, to) {
      return all.filter((d) => d >= from && d <= to && (marketDays.includes(d) || d < marketDays[0]));
    },
    async fins(d) {
      this.calls.fins++;
      return finsByDate.get(d) ?? [];
    },
    async bars(d) {
      this.calls.bars++;
      const t = marketDays.indexOf(d);
      if (t < 0) return [];
      return codes.map((code, s) => {
        const o = open[s][t];
        const isStuck = stuck.has(code) && plan.some((p) => p.code === code && p.dIdx + 1 === t);
        return { Code: `${code}0`, AdjO: o, O: o, H: isStuck ? o : o * 1.01, L: o * 0.99, C: o, UL: isStuck ? '1' : '0', LL: '0', Va: 1e9, AdjFactor: 1 };
      });
    },
  };
  return { provider, plan, marketDays, START, open, codes, stuck, T };
}

test('通し: 買う日は開示の翌営業日、成績は始値どうしの比、買えない日は集計から除く', async () => {
  const w = makeWorld();
  const st = newState(w.START);
  const cfg = {};
  const today = w.marketDays[w.marketDays.length - 1];
  const res = await advance({ state: st, provider: w.provider, today, cfg });
  assert.equal(res.stoppedAt, null);

  // 候補は開始日以降の上方修正だけ
  assert.ok(st.candidates.every((c) => c.discDate >= w.START && c.revOP > 0));
  const expected = w.plan.filter((p) => p.kind !== 'down').length;
  assert.equal(st.candidates.length, expected);

  const sIdx = new Map(w.codes.map((c, i) => [c, i]));
  for (const c of st.candidates.slice(0, 40)) {
    const dIdx = w.marketDays.indexOf(c.discDate);
    assert.equal(c.entryDate, w.marketDays[dIdx + 1], 'entry is next trading day');
    const s = sIdx.get(c.code);
    const r5 = c.results[5];
    assert.ok(r5 && r5.valid);
    const manual = w.open[s][dIdx + 1 + 5] / w.open[s][dIdx + 1] - 1;
    assert.ok(Math.abs(r5.ret - manual) < 1e-9, `${c.code} ${r5.ret} vs ${manual}`);
    assert.equal(r5.exitDate, w.marketDays[dIdx + 1 + 5]);
  }

  // 寄りがストップ高の銘柄は「買えた前提」から外れる
  const stuckCands = st.candidates.filter((c) => w.stuck.has(c.code));
  assert.ok(stuckCands.length > 5);
  assert.ok(stuckCands.every((c) => !buyable(c)));
  assert.ok(stuckCands.every((c) => (c.entry.flags & TFLAG.UL) && (c.entry.flags & TFLAG.OPEN_AT_HIGH)));

  const sum = summarizeTracking(st, cfg);
  assert.equal(sum.counts.total, expected);
  assert.equal(sum.counts.limitUpOpen, stuckCands.length);
  const A5 = sum.groups.A.byHold[5];
  assert.ok(A5.n > 20, `A n ${A5.n}`);
  assert.ok(A5.ex.mean > 0.01, `A mean ${A5.ex.mean}`);
  const L5 = sum.groups.L.byHold[5];
  assert.ok(Math.abs(L5.ex.mean) < 0.012, `L mean ${L5.ex.mean}`);
  // 買えない銘柄の急騰が混ざっていないこと(混ざるとAは2%を超える)
  assert.ok(A5.ex.mean < 0.03, `A mean too high ${A5.ex.mean}`);

  const report = formatTrackingReport(st, sum);
  assert.ok(report.includes('追跡検証'));
  assert.ok(report.includes('検証時の超過'));
  const csv = candidatesCsv(st);
  assert.equal(csv.split('\n').length, st.candidates.length + 1);
  assert.ok(formatTodayList(st).includes('候補'));
});

test('状態を保存して続きから再開しても、一気に処理した結果と同じになる', async () => {
  const w = makeWorld(9);
  const today = w.marketDays[w.marketDays.length - 1];
  const full = newState(w.START);
  await advance({ state: full, provider: w.provider, today, cfg: {} });

  const part = newState(w.START);
  const mid = w.marketDays[w.marketDays.indexOf(w.START) + 17];
  await advance({ state: part, provider: w.provider, today: mid, cfg: {} });
  const restored = JSON.parse(JSON.stringify(part));
  assert.equal(restored.processedThrough, mid);
  await advance({ state: restored, provider: w.provider, today, cfg: {} });

  const strip = (s) => JSON.stringify(s.candidates);
  assert.equal(strip(restored), strip(full));
  assert.equal(restored.processedThrough, full.processedThrough);
});

test('日足がまだ無い日は処理を止め、次回その日からやり直す', async () => {
  const w = makeWorld(3);
  const st = newState(w.START);
  const day = w.marketDays[w.marketDays.indexOf(w.START) + 10];
  const orig = w.provider.bars.bind(w.provider);
  w.provider.bars = async (d) => (d === day ? [] : orig(d));
  const res = await advance({ state: st, provider: w.provider, today: day, cfg: {} });
  assert.equal(res.stoppedAt, day);
  assert.ok(st.processedThrough < day);
  w.provider.bars = orig;
  const res2 = await advance({ state: st, provider: w.provider, today: day, cfg: {} });
  assert.equal(res2.stoppedAt, null);
  assert.equal(st.processedThrough, day);
  // 止まる前に記録した開示が、やり直しで二重にならない
  const keys = st.candidates.map((c) => `${c.code}|${c.discDate}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('遅れて開示された分は次回の取り直しで拾われる', async () => {
  const w = makeWorld(4);
  const st = newState(w.START);
  const d1 = w.marketDays[w.marketDays.indexOf(w.START) + 5];
  const d2 = w.marketDays[w.marketDays.indexOf(w.START) + 6];
  const late = { Code: '99990', DiscDate: d1, DiscTime: '22:00:00', DocType: 'EarnForecastRevision', CurPerType: '2Q', CurPerEn: '2025-09-30', CurFYEn: '2027-03-31', NxtFYEn: '2028-03-31', FOP: '110' };
  const base = { ...late, DiscTime: '09:30:00', FOP: '100', DiscDate: addDays(d1, -3) };
  // 基準の予想を先に入れておく
  const orig = w.provider.fins.bind(w.provider);
  let released = false;
  w.provider.fins = async (d) => {
    const rows = await orig(d);
    if (d === addDays(d1, -3)) return [...rows, base];
    if (d === d1 && released) return [...rows, late];
    return rows;
  };
  await advance({ state: st, provider: w.provider, today: d1, cfg: {} });
  assert.ok(!st.candidates.some((c) => c.code === '9999'));
  released = true;
  await advance({ state: st, provider: w.provider, today: d2, cfg: {} });
  const got = st.candidates.find((c) => c.code === '9999');
  assert.ok(got, 'late disclosure picked up');
  assert.equal(got.discDate, d1);
});
