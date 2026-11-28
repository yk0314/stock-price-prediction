import test from 'node:test';
import assert from 'node:assert/strict';
import { FLAG, runRevisionStudy, formatRevisionReport, VARIANTS, SIZE_BUCKETS } from '../src/revisionStudy.js';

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

// 大きい上方修正の一部が「寄りがストップ高」(買えない)になる合成データ。
// drift: 'flagged' = 買えない銘柄にだけ上昇が出る / 'unflagged' = 買える銘柄にだけ出る / 'none'
function makeDataset({ drift, withFlags = true, seed = 11 }) {
  const r = rng(seed);
  const T = 360;
  const days = weekdays('2023-01-02', T);
  const S = 260;
  const stocks = [];
  const events = [];
  const seasons = [];
  for (let k = 20; k + 8 < T; k += 30) seasons.push(k);
  for (let s = 0; s < S; s++) {
    const code = String(2000 + s);
    const open = new Float64Array(T);
    const va = new Float64Array(T).fill(1e9);
    const flags = new Uint8Array(T);
    const shock = new Float64Array(T);
    for (let t = 0; t < T; t++) shock[t] = 0.012 * gauss(r);
    for (const k of seasons) {
      const d = k + Math.floor(r() * 5);
      const entry = d + 1;
      const big = r() < 0.3;
      const v = big ? 0.3 + r() * 0.3 : -0.2 + r() * 0.3;
      const stuck = big && r() < 0.5; // 寄りがストップ高
      if (stuck) flags[entry] = FLAG.UL | FLAG.OPEN_AT_HIGH;
      const driftOn = big && ((drift === 'flagged' && stuck) || (drift === 'unflagged' && !stuck));
      if (driftOn) for (let t = entry; t < entry + 5; t++) shock[t + 1] += 0.004;
      events.push({
        code,
        date: days[d],
        time: big && r() < 0.5 ? '15:00:00' : '13:30:00',
        cls: r() < 0.5 ? 'REV' : 'FS',
        perType: 'Q',
        signals: { opYoY: null, epsYoY: null, salesYoY: null, guideOP: null, revOP: v },
      });
    }
    let p = 1000;
    for (let t = 0; t < T; t++) {
      p *= Math.exp(shock[t]);
      open[t] = p;
    }
    stocks.push(withFlags ? { code, open, va, flags } : { code, open, va });
  }
  return { days, stocks, events };
}

const opts = (ds) => ({ exploreEnd: ds.days[180], holds: [1, 5], minN: 30 });

test('上昇が「買えない銘柄」にだけ出る場合: 除外なしでは通過、寄りストップ高を除くと消える', () => {
  const ds = makeDataset({ drift: 'flagged' });
  const res = runRevisionStudy(ds, opts(ds));
  const all5 = res.feasibility.top20.variants.all[5];
  const open5 = res.feasibility.top20.variants.open[5];
  assert.equal(all5.pass, true, `all explore ${all5.explore.ex.mean} confirm ${all5.confirm.ex.mean}`);
  assert.equal(open5.pass, false);
  assert.ok(Math.abs(open5.confirm.ex.mean) < 0.006, `open confirm ${open5.confirm.ex.mean}`);
  assert.ok(open5.confirm.removedShare > 0.2, `removed ${open5.confirm.removedShare}`);
  // 最も厳しい除外でも同じ結論
  assert.equal(res.feasibility.top20.variants.ul[5].pass, false);
});

test('上昇が「買える銘柄」に出る場合: 寄りストップ高を除いても通過する', () => {
  const ds = makeDataset({ drift: 'unflagged' });
  const res = runRevisionStudy(ds, opts(ds));
  const open5 = res.feasibility.top20.variants.open[5];
  assert.equal(open5.pass, true, `open explore ${open5.explore.ex.mean} confirm ${open5.confirm.ex.mean}`);
  assert.ok(open5.confirm.ex.mean > 0.008);
});

test('効果なし: どの除外でも通過しない', () => {
  const ds = makeDataset({ drift: 'none' });
  const res = runRevisionStudy(ds, opts(ds));
  for (const v of VARIANTS) {
    assert.equal(res.feasibility.top20.variants[v.key][5].pass, false, v.key);
  }
});

test('大きさ別: 大きい上方修正の区分だけに効果が出る', () => {
  const ds = makeDataset({ drift: 'unflagged' });
  const res = runRevisionStudy(ds, opts(ds));
  const big = res.size[5]['20-50'];
  const small = res.size[5]['-10-0'];
  assert.ok(big.confirm.ex.mean > 0.006, `big ${big.confirm.ex.mean}`);
  assert.ok(Math.abs(small.confirm.ex.mean) < 0.005, `small ${small.confirm.ex.mean}`);
  assert.equal(Object.keys(res.size[5]).length, SIZE_BUCKETS.length);
});

test('開示時間帯・種別の分割が全イベントを網羅する', () => {
  const ds = makeDataset({ drift: 'none' });
  const res = runRevisionStudy(ds, opts(ds));
  const t = res.timing[1];
  const nTime =
    t['time:pre'].confirm.n + t['time:intraday'].confirm.n + t['time:after'].confirm.n + t['time:unknown'].confirm.n;
  const nCls = t['cls:REV'].confirm.n + t['cls:FS'].confirm.n;
  assert.equal(nTime, nCls);
  assert.ok(t['time:after'].confirm.n > 0 && t['time:intraday'].confirm.n > 0);
});

test('フラグが無いデータでも落ちず、除外なしと同じ結果になる', () => {
  const ds = makeDataset({ drift: 'unflagged', withFlags: false });
  const res = runRevisionStudy(ds, opts(ds));
  assert.equal(res.meta.hasFlags, false);
  const a = res.feasibility.top20.variants.all[5].confirm.n;
  const b = res.feasibility.top20.variants.open[5].confirm.n;
  assert.equal(a, b);
  assert.ok(formatRevisionReport(res).includes('取得し直してください'));
});

test('レポート文字列', () => {
  const ds = makeDataset({ drift: 'unflagged' });
  const txt = formatRevisionReport(runRevisionStudy(ds, opts(ds)));
  for (const k of ['0. 買う日の様子', '1. 買えなかった銘柄を除くと', '2. 修正率の大きさ別', '3. 開示種別・開示時間帯別']) {
    assert.ok(txt.includes(k), k);
  }
});
