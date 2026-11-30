import test from 'node:test';
import assert from 'node:assert/strict';
import { computeAtrPct, runMoveStudy, formatMoveReport } from '../src/moveStudy.js';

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

// 銘柄ごとにボラティリティが違う合成データ(ボラが大きいほど値幅が大きい)
function makeDataset({ S = 240, T = 300, va = 1e9, seed = 3 } = {}) {
  const r = rng(seed);
  const days = weekdays('2023-01-02', T);
  const sigmas = [0.004, 0.008, 0.015, 0.03];
  const stocks = [];
  for (let s = 0; s < S; s++) {
    const sg = sigmas[s % 4];
    const open = new Float32Array(T);
    const high = new Float32Array(T);
    const low = new Float32Array(T);
    const close = new Float32Array(T);
    const vaA = new Float32Array(T).fill(va);
    let p = 1000;
    for (let t = 0; t < T; t++) {
      const o = p * Math.exp(sg * 0.3 * gauss(r));
      const c = o * Math.exp(sg * gauss(r));
      open[t] = o;
      close[t] = c;
      high[t] = Math.max(o, c) * (1 + Math.abs(gauss(r)) * sg * 0.5);
      low[t] = Math.min(o, c) * (1 - Math.abs(gauss(r)) * sg * 0.5);
      p = c;
    }
    stocks.push({ code: String(5000 + s), open, high, low, close, va: vaA, sg });
  }
  return { days, stocks };
}

test('ATR%: 手計算と一致し、未来のデータを使わない', () => {
  const high = Float32Array.from([10, 11, 12, 11, 13, 12]);
  const low = Float32Array.from([9, 10, 10, 9, 11, 10]);
  const close = Float32Array.from([9.5, 10.5, 11, 10, 12, 11]);
  const atr = computeAtrPct(high, low, close, 3);
  // t=3: TR1=max(1,|11-9.5|,|10-9.5|)=1.5, TR2=max(2,|12-10.5|,|10-10.5|)=2, TR3=max(2,|11-11|,|9-11|)=2 → 平均1.8333 / 終値10
  assert.ok(Math.abs(atr[3] - 1.8333333 / 10) < 1e-5, `atr3 ${atr[3]}`);
  assert.ok(Number.isNaN(atr[2])); // 日数が足りない
  // t までのデータだけで計算しても同じ(= t より後を見ていない)
  for (let t = 3; t < 6; t++) {
    const cut = computeAtrPct(high.slice(0, t + 1), low.slice(0, t + 1), close.slice(0, t + 1), 3);
    assert.ok(Math.abs(cut[t] - atr[t]) < 1e-7, `t=${t}`);
  }
});

test('区分表: ボラが大きい区分ほど上昇余地・値幅・動く割合が大きくなる', () => {
  const ds = makeDataset();
  const res = runMoveStudy(ds, { exploreEnd: ds.days[150], holds: [5], minVa: 1e6 });
  const r = res.byHold[5];
  assert.ok(r.n > 10000, `n ${r.n}`);
  const f = r.fixed.filter((x) => x.n > 0);
  assert.equal(f.length, 10);
  for (let k = 1; k < f.length; k++) {
    assert.ok(f[k].atrMed >= f[k - 1].atrMed, `atr monotone ${k}`);
  }
  assert.ok(f[9].upMed > f[0].upMed * 3, `up ${f[0].upMed} → ${f[9].upMed}`);
  assert.ok(f[9].rngMed > f[0].rngMed * 3);
  assert.ok(f[0].dormant > f[9].dormant, `dormant ${f[0].dormant} vs ${f[9].dormant}`);
  // 区切りは昇順
  for (let k = 1; k < r.cuts.length; k++) assert.ok(r.cuts[k] >= r.cuts[k - 1]);
  // 区分の件数の合計 = 全体
  assert.equal(f.reduce((a, x) => a + x.n, 0), r.n);
  // 日ごとの相対順位は、各区分がほぼ同じ件数
  const rel = r.relative;
  const tot = rel.reduce((a, x) => a + x.n, 0);
  for (const x of rel) assert.ok(Math.abs(x.n / tot - 0.2) < 0.02, `rel share ${x.n / tot}`);
});

test('下落余地は負、上昇余地は0以上(保有中の最高値・最安値)', () => {
  const ds = makeDataset({ S: 80, T: 200 });
  const res = runMoveStudy(ds, { exploreEnd: ds.days[100], holds: [3], minVa: 1e6 });
  for (const s of res.byHold[3].fixed) {
    if (!s.n) continue;
    assert.ok(s.dnMed <= 0, `dn ${s.dnMed}`);
    assert.ok(s.upMed >= -1e-6, `up ${s.upMed}`);
  }
});

test('固定の区切りは探索期間だけから決まる(確認期間の値動きで変わらない)', () => {
  const ds = makeDataset({ S: 120, T: 260 });
  const a = runMoveStudy(ds, { exploreEnd: ds.days[130], holds: [5], minVa: 1e6 });
  // 確認期間(130日目より後)のボラを2倍にしても区切りは変わらない
  for (const st of ds.stocks) {
    for (let t = 135; t < ds.days.length; t++) {
      st.high[t] = st.close[t] * 1.1;
      st.low[t] = st.close[t] * 0.9;
    }
  }
  const b = runMoveStudy(ds, { exploreEnd: ds.days[130], holds: [5], minVa: 1e6 });
  assert.deepEqual(a.byHold[5].cuts.slice(0, 3), b.byHold[5].cuts.slice(0, 3));
});

test('流動性が足りないと対象外になり、落ちない', () => {
  const ds = makeDataset({ S: 60, T: 120, va: 1e5 });
  const res = runMoveStudy(ds, { exploreEnd: ds.days[60], holds: [5], minVa: 5e7 });
  assert.equal(res.byHold[5].n, 0);
  assert.ok(formatMoveReport(res).includes('動く量の見込み'));
});

test('レポートに主要な表が出る', () => {
  const ds = makeDataset({ S: 100, T: 220 });
  const txt = formatMoveReport(runMoveStudy(ds, { exploreEnd: ds.days[110], holds: [5], minVa: 1e6 }));
  for (const k of ['0. ATR%の年別分布', '固定の区切り', '日ごとの相対順位', '年別']) assert.ok(txt.includes(k), k);
});
