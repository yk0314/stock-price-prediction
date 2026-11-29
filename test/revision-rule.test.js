import test from 'node:test';
import assert from 'node:assert/strict';
import { FLAG } from '../src/revisionStudy.js';
import { runRuleCheck, formatRuleReport, RULES } from '../src/revisionRuleCheck.js';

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
function weekdays(startIso, n) {
  const out = [];
  const d = new Date(`${startIso}T00:00:00Z`);
  while (out.length < n) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// 上昇が「小幅 × 場中」のイベントにだけ出る合成データ。
// stuckSmallIntraday: その中の一部が寄りストップ高(買えない)で、さらに大きく跳ねる。
function makeDataset({ plant = 'smallIntraday', stuckJump = false, seed = 21 }) {
  const r = rng(seed);
  const T = 360;
  const days = weekdays('2023-01-02', T);
  const S = 320;
  const stocks = [];
  const events = [];
  const seasons = [];
  for (let k = 20; k + 8 < T; k += 30) seasons.push(k);
  for (let s = 0; s < S; s++) {
    const code = String(3000 + s);
    const open = new Float64Array(T);
    const va = new Float64Array(T).fill(1e9);
    const flags = new Uint8Array(T);
    const shock = new Float64Array(T);
    for (let t = 0; t < T; t++) shock[t] = 0.012 * gauss(r);
    for (const k of seasons) {
      const d = k + Math.floor(r() * 5);
      const entry = d + 1;
      const u = r();
      const v = u < 0.35 ? 0.01 + r() * 0.08 : u < 0.65 ? 0.12 + r() * 0.4 : 0; // 小幅 / 大 / 据え置き
      const isIntraday = r() < 0.5;
      const isSmall = v > 0 && v < 0.1;
      const stuck = stuckJump && isSmall && isIntraday && r() < 0.3;
      if (stuck) {
        flags[entry] = FLAG.UL | FLAG.OPEN_AT_HIGH;
        for (let t = entry; t < entry + 5; t++) shock[t + 1] += 0.02; // 買えない銘柄の急騰
      } else if (plant === 'smallIntraday' && isSmall && isIntraday) {
        for (let t = entry; t < entry + 5; t++) shock[t + 1] += 0.004;
      }
      events.push({
        code,
        date: days[d],
        time: isIntraday ? '13:30:00' : '15:00:00',
        cls: 'FS',
        perType: 'Q',
        signals: { opYoY: null, epsYoY: null, salesYoY: null, guideOP: null, revOP: v },
      });
    }
    let p = 1000;
    for (let t = 0; t < T; t++) {
      p *= Math.exp(shock[t]);
      open[t] = p;
    }
    stocks.push({ code, open, va, flags });
  }
  return { days, stocks, events };
}
const opts = (ds) => ({ exploreEnd: ds.days[180], holds: [5], minYearN: 30 });

test('効果が「小幅×場中」にだけある場合: ABが最も強く、診断の3行はほぼ0', () => {
  const ds = makeDataset({});
  const res = runRuleCheck(ds, opts(ds));
  const g = (k) => res.rules[k].byHold[5];
  assert.ok(g('AB').all.mean > 0.012, `AB ${g('AB').all.mean}`);
  assert.ok(g('AB').all.mean > g('A').all.mean && g('AB').all.mean > g('B').all.mean);
  assert.ok(Math.abs(g('A_off').all.mean) < 0.006, `A_off ${g('A_off').all.mean}`);
  assert.ok(Math.abs(g('B_large').all.mean) < 0.006, `B_large ${g('B_large').all.mean}`);
  assert.ok(Math.abs(g('large_off').all.mean) < 0.006, `large_off ${g('large_off').all.mean}`);
});

test('年別: 効果が一定なら正の年が全部。効果なしなら平均はほぼ0', () => {
  const ds = makeDataset({});
  const g = runRuleCheck(ds, opts(ds)).rules.AB.byHold[5];
  assert.ok(g.yearsTotal >= 2, `years ${g.yearsTotal}`);
  assert.equal(g.yearsPositive, g.yearsTotal);
  const none = makeDataset({ plant: 'none' });
  const gn = runRuleCheck(none, opts(none)).rules.AB.byHold[5];
  assert.ok(Math.abs(gn.all.mean) < 0.006, `none ${gn.all.mean}`);
});

test('コスト後とコスト大は、超過から差し引いた値になる', () => {
  const ds = makeDataset({});
  const x = runRuleCheck(ds, opts(ds)).rules.AB.byHold[5];
  assert.ok(Math.abs(x.net - (x.all.mean - 0.003)) < 1e-12);
  assert.ok(Math.abs(x.netExtra - (x.all.mean - 0.006)) < 1e-12);
});

test('寄りがストップ高の銘柄が急騰しても、買えない分は成績に入らない', () => {
  const ds = makeDataset({ plant: 'none', stuckJump: true });
  const res = runRuleCheck(ds, opts(ds));
  assert.ok(Math.abs(res.rules.AB.byHold[5].all.mean) < 0.006, `AB ${res.rules.AB.byHold[5].all.mean}`);
});

test('レポート文字列に全ルールが出る', () => {
  const ds = makeDataset({});
  const txt = formatRuleReport(runRuleCheck(ds, opts(ds)));
  for (const rule of RULES) assert.ok(txt.includes(rule.label), rule.key);
  assert.ok(txt.includes('正の年'));
});
