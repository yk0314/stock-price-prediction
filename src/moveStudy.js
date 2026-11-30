// 「動く量の見込み」(ATR%)の区分表。保有銘柄の手放し基準を決めるための検証。
//
// 問い: 判定日の ATR% が小さい銘柄は、その後 h 営業日でどれだけ動き、どれだけ上がる余地があるか。
//       そして、その区分に入る銘柄を手放して他へ回すと、平均では得か損か。
//
// 定義(リーク防止):
//   判定日 t = 引け後。ATR%(t) = 直近14日の平均TR / 終値(t)。t までのデータだけを使う。
//   買い = 翌営業日 i = t+1 の始値。売り = h営業日後 i+h の始値。
//   上昇余地 = max(高値[i .. i+h-1]) / 始値[i] − 1(保有中に付いた最高値までの上昇率)
//   下落余地 = min(安値[i .. i+h-1]) / 始値[i] − 1
//   値幅     = (最高値 − 最安値) / 始値[i]
//   超過     = (始値[i+h]/始値[i] − 1) − 同じ日の流動性ある全銘柄の平均
//   動かない = 上昇余地が dormant(既定1%)未満
//   流動性   = 判定日までの20営業日の平均売買代金が minVa 以上(earningsStudy.js と同じ)
// 価格はすべて調整済み。ネットワークには触れない純粋な計算モジュール。

import { clusterMean, computeLiquidity, quantileSorted } from './earningsStudy.js';

export const MOVE_DEFAULTS = {
  holds: [3, 5, 10],
  atrWindow: 14,
  minVa: 50_000_000,
  vaWindow: 20,
  costPct: 0.3,
  exploreEnd: '2024-06-30',
  buckets: 10, // 固定の区切り(探索期間の分布で決める)
  relBuckets: 5, // 日ごとの相対順位
  dormant: 0.01,
  reach: [0.03, 0.05], // 「保有中に+3% / +5%まで上がった」割合
};

export function computeAtrPct(high, low, close, win = 14) {
  const T = close.length;
  const out = new Float32Array(T).fill(NaN);
  const tr = new Float64Array(T).fill(NaN);
  for (let k = 1; k < T; k++) {
    const h = high[k];
    const l = low[k];
    const c = close[k - 1];
    if (h > 0 && l > 0 && c > 0) tr[k] = Math.max(h - l, Math.abs(h - c), Math.abs(l - c));
  }
  let sum = 0;
  let cnt = 0;
  for (let t = 0; t < T; t++) {
    if (Number.isFinite(tr[t])) {
      sum += tr[t];
      cnt++;
    }
    const j = t - win;
    if (j >= 0 && Number.isFinite(tr[j])) {
      sum -= tr[j];
      cnt--;
    }
    if (cnt === win && close[t] > 0) out[t] = sum / win / close[t];
  }
  return out;
}

function median(arr) {
  const n = arr.length;
  if (!n) return NaN;
  const a = Float64Array.from(arr).sort();
  return quantileSorted(a, 0.5);
}
const meanOf = (arr) => {
  let s = 0;
  for (const v of arr) s += v;
  return arr.length ? s / arr.length : NaN;
};

export function runMoveStudy(dataset, options = {}) {
  const o = { ...MOVE_DEFAULTS, ...options };
  const { days, stocks } = dataset;
  const T = days.length;
  const S = stocks.length;
  const isExplore = (i) => days[i] <= o.exploreEnd;
  const liq = computeLiquidity(stocks, T, o);
  const atr = stocks.map((st) => computeAtrPct(st.high, st.low, st.close, o.atrWindow));
  const cost = o.costPct / 100;

  const result = { meta: { firstDay: days[0], lastDay: days[T - 1], days: T, stocks: S, options: o }, byHold: {}, yearly: null };

  // --- 年別の ATR% の分布(固定の区切りが年によってずれるか)
  {
    const byYear = new Map();
    for (let s = 0; s < S; s++) {
      for (let i = 1; i < T; i++) {
        if (!liq[s * T + i]) continue;
        const v = atr[s][i - 1];
        if (!Number.isFinite(v)) continue;
        const y = days[i].slice(0, 4);
        if (!byYear.has(y)) byYear.set(y, []);
        byYear.get(y).push(v);
      }
    }
    result.atrByYear = {};
    for (const [y, arr] of [...byYear.entries()].sort()) {
      const a = Float32Array.from(arr).sort();
      result.atrByYear[y] = { n: a.length, q20: quantileSorted(a, 0.2), q40: quantileSorted(a, 0.4), q50: quantileSorted(a, 0.5), q60: quantileSorted(a, 0.6), q80: quantileSorted(a, 0.8) };
    }
  }

  for (const h of o.holds) {
    // パス1: 同じ日の全銘柄平均
    const allSum = new Float64Array(T);
    const allCnt = new Int32Array(T);
    let N = 0;
    const valid = (s, i) => {
      if (i < 1 || i + h >= T || !liq[s * T + i]) return false;
      if (!Number.isFinite(atr[s][i - 1])) return false;
      const st = stocks[s];
      if (!(st.open[i] > 0 && st.open[i + h] > 0)) return false;
      for (let k = i; k < i + h; k++) if (!(st.high[k] > 0 && st.low[k] > 0)) return false;
      return true;
    };
    for (let s = 0; s < S; s++) {
      const st = stocks[s];
      for (let i = 1; i + h < T; i++) {
        if (!valid(s, i)) continue;
        allSum[i] += st.open[i + h] / st.open[i] - 1;
        allCnt[i]++;
        N++;
      }
    }
    const mkt = new Float64Array(T).fill(NaN);
    for (let i = 0; i < T; i++) if (allCnt[i] >= 50) mkt[i] = allSum[i] / allCnt[i];

    // パス2: 記録
    const rAtr = new Float32Array(N);
    const rUp = new Float32Array(N);
    const rDn = new Float32Array(N);
    const rRng = new Float32Array(N);
    const rRet = new Float32Array(N);
    const rDay = new Int32Array(N);
    let n = 0;
    for (let s = 0; s < S; s++) {
      const st = stocks[s];
      for (let i = 1; i + h < T; i++) {
        if (!valid(s, i)) continue;
        let mx = -Infinity;
        let mn = Infinity;
        for (let k = i; k < i + h; k++) {
          if (st.high[k] > mx) mx = st.high[k];
          if (st.low[k] < mn) mn = st.low[k];
        }
        const o0 = st.open[i];
        rAtr[n] = atr[s][i - 1];
        rUp[n] = mx / o0 - 1;
        rDn[n] = mn / o0 - 1;
        rRng[n] = (mx - mn) / o0;
        rRet[n] = st.open[i + h] / o0 - 1;
        rDay[n] = i;
        n++;
      }
    }

    // 固定の区切り: 探索期間の ATR% の分布
    const ex = [];
    for (let r = 0; r < N; r++) if (isExplore(rDay[r])) ex.push(rAtr[r]);
    const exSorted = Float32Array.from(ex).sort();
    const cuts = [];
    for (let k = 1; k < o.buckets; k++) cuts.push(quantileSorted(exSorted, k / o.buckets));
    const fixedBucket = new Uint8Array(N);
    for (let r = 0; r < N; r++) {
      let b = 0;
      const v = rAtr[r];
      while (b < cuts.length && v > cuts[b]) b++;
      fixedBucket[r] = b;
    }

    // 日ごとの相対順位
    const dayCount = new Int32Array(T + 1);
    for (let r = 0; r < N; r++) dayCount[rDay[r] + 1]++;
    for (let i = 0; i < T; i++) dayCount[i + 1] += dayCount[i];
    const order = new Int32Array(N);
    const fill = dayCount.slice(0, T);
    for (let r = 0; r < N; r++) order[fill[rDay[r]]++] = r;
    const relBucket = new Uint8Array(N);
    for (let i = 0; i < T; i++) {
      const a = dayCount[i];
      const b = dayCount[i + 1];
      const m = b - a;
      if (m < 50) {
        for (let q = a; q < b; q++) relBucket[order[q]] = 255;
        continue;
      }
      const idx = Array.from(order.subarray(a, b)).sort((x, y) => rAtr[x] - rAtr[y]);
      for (let q = 0; q < m; q++) relBucket[idx[q]] = Math.min(o.relBuckets - 1, Math.floor((q * o.relBuckets) / m));
    }

    const stat = (rows) => {
      const m = rows.length;
      if (!m) {
        return {
          n: 0,
          atrMed: NaN,
          upMed: NaN,
          upMean: NaN,
          dnMed: NaN,
          rngMed: NaN,
          dormant: NaN,
          reach: o.reach.map(() => NaN),
          exMean: NaN,
          exExplore: clusterMean([], []),
          exConfirm: clusterMean([], []),
        };
      }
      const up = new Float64Array(m);
      const dn = new Float64Array(m);
      const rng = new Float64Array(m);
      const at = new Float64Array(m);
      const exAll = [];
      const exE = [];
      const exC = [];
      const clE = [];
      const clC = [];
      let dorm = 0;
      const reach = o.reach.map(() => 0);
      for (let q = 0; q < m; q++) {
        const r = rows[q];
        up[q] = rUp[r];
        dn[q] = rDn[r];
        rng[q] = rRng[r];
        at[q] = rAtr[r];
        if (rUp[r] < o.dormant) dorm++;
        o.reach.forEach((x, k) => {
          if (rUp[r] >= x) reach[k]++;
        });
        const mk = mkt[rDay[r]];
        if (Number.isFinite(mk)) {
          const e = rRet[r] - mk;
          exAll.push(e);
          if (isExplore(rDay[r])) {
            exE.push(e);
            clE.push(rDay[r]);
          } else {
            exC.push(e);
            clC.push(rDay[r]);
          }
        }
      }
      return {
        n: m,
        atrMed: median(at),
        upMed: median(up),
        upMean: meanOf(up),
        dnMed: median(dn),
        rngMed: median(rng),
        dormant: dorm / m,
        reach: reach.map((c) => c / m),
        exMean: meanOf(exAll),
        exExplore: clusterMean(exE, clE),
        exConfirm: clusterMean(exC, clC),
      };
    };

    const group = (assign, count) => {
      const lists = Array.from({ length: count }, () => []);
      for (let r = 0; r < N; r++) {
        const b = assign[r];
        if (b < count) lists[b].push(r);
      }
      return lists.map(stat);
    };

    const fixedStats = group(fixedBucket, o.buckets);
    const relStats = group(relBucket, o.relBuckets);
    const all = stat(Array.from({ length: N }, (_, r) => r));

    // 固定の下位20%(最初の2区分)を年別に: 該当割合と、動かない割合・上昇余地
    const lowRows = new Map();
    const totalByYear = new Map();
    const lowCut = Math.max(1, Math.round(o.buckets / 5));
    for (let r = 0; r < N; r++) {
      const y = days[rDay[r]].slice(0, 4);
      totalByYear.set(y, (totalByYear.get(y) ?? 0) + 1);
      if (fixedBucket[r] < lowCut) {
        if (!lowRows.has(y)) lowRows.set(y, []);
        lowRows.get(y).push(r);
      }
    }
    const yearly = {};
    for (const [y, tot] of [...totalByYear.entries()].sort()) {
      const rows = lowRows.get(y) ?? [];
      const st = stat(rows);
      yearly[y] = { share: rows.length / tot, n: rows.length, dormant: st.dormant, upMed: st.upMed, exMean: st.exMean };
    }

    result.byHold[h] = { n: N, cuts, all, fixed: fixedStats, relative: relStats, lowYearly: yearly };
  }
  return result;
}

const p = (v, d = 1) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : 'n/a');
const sp = (v, d = 2) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : 'n/a');
const ci = (r) => (r && r.n >= 2 && Number.isFinite(r.se) ? `${sp(r.mean)}[${sp(r.lo)},${sp(r.hi)}]` : 'n/a');

export function formatMoveReport(res) {
  const o = res.meta.options;
  const L = [];
  L.push('=== 動く量の見込み(ATR%)の区分表 ===');
  L.push(
    `期間 ${res.meta.firstDay} 〜 ${res.meta.lastDay} / ${res.meta.days}営業日 / ${res.meta.stocks}銘柄 / ATR=${o.atrWindow}日 / 流動性 直前${o.vaWindow}日の平均売買代金≥${(o.minVa / 1e6).toFixed(0)}百万円 / 探索 〜${o.exploreEnd}・確認 それ以降`,
  );
  L.push('判定日=引け後。買い=翌営業日の始値、売り=h日後の始値。上昇余地=保有中の最高値までの上昇率、下落余地=最安値までの下落率、動かない=上昇余地が' + p(o.dormant, 0) + '未満');
  L.push('超過=h日後の始値でのリターン − 同じ日の流動性ある全銘柄の平均(コスト未控除。区間は同じ日の銘柄をまとめた95%区間)');
  L.push('');
  L.push('--- 0. ATR%の年別分布(固定の区切りが年によってずれるか) ---');
  for (const [y, v] of Object.entries(res.atrByYear)) {
    L.push(`  ${y}: 下位20% ${p(v.q20, 2)} / 40% ${p(v.q40, 2)} / 中央 ${p(v.q50, 2)} / 60% ${p(v.q60, 2)} / 80% ${p(v.q80, 2)} (n=${v.n})`);
  }
  for (const h of o.holds) {
    const r = res.byHold[h];
    L.push('');
    L.push(`--- ${h}日保有 ---`);
    L.push(`固定の区切り(探索期間の十分位のATR%): ${r.cuts.map((c) => p(c, 2)).join(' / ')}`);
    L.push(`全体: n=${r.all.n} 上昇余地 中央${p(r.all.upMed)}・平均${p(r.all.upMean)} 動かない${p(r.all.dormant)} 到達 +${o.reach.map((x, k) => `${(x * 100).toFixed(0)}%:${p(r.all.reach[k], 0)}`).join(' / +')} 超過${sp(r.all.exMean)}`);
    L.push('[固定の区切り: 区分1=最も動かない 〜 区分' + o.buckets + '=最も動く]');
    r.fixed.forEach((s, b) => {
      if (!s.n) return;
      L.push(
        `  区分${b + 1}: ATR中央${p(s.atrMed, 2)} n=${s.n} / 上昇余地 中央${p(s.upMed)} 平均${p(s.upMean)} 動かない${p(s.dormant, 0)} 到達${o.reach.map((x, k) => `+${(x * 100).toFixed(0)}%:${p(s.reach[k], 0)}`).join(' ')} / 下落余地 中央${p(s.dnMed)} 値幅 中央${p(s.rngMed)} / 超過 探索${ci(s.exExplore)} 確認${ci(s.exConfirm)}`,
      );
    });
    L.push('[日ごとの相対順位(五分位): 区分1=その日に最も動かない20%]');
    r.relative.forEach((s, b) => {
      if (!s.n) return;
      L.push(
        `  区分${b + 1}: n=${s.n} / 上昇余地 中央${p(s.upMed)} 動かない${p(s.dormant, 0)} 到達${o.reach.map((x, k) => `+${(x * 100).toFixed(0)}%:${p(s.reach[k], 0)}`).join(' ')} / 超過 探索${ci(s.exExplore)} 確認${ci(s.exConfirm)}`,
      );
    });
    L.push('[固定の下位20%(区分1〜2)を年別に: 全体に占める割合 / 動かない割合 / 上昇余地の中央値 / 超過]');
    for (const [y, v] of Object.entries(r.lowYearly)) {
      L.push(`  ${y}: 占める割合${p(v.share, 0)} (n=${v.n}) 動かない${p(v.dormant, 0)} 上昇余地${p(v.upMed)} 超過${sp(v.exMean)}`);
    }
  }
  L.push('');
  L.push('見方: 手放し基準の候補は「動かない割合が高く、上昇余地の中央値が小さい区分」。ただし超過が高い区分なら、手放すと平均では損になりうる(低ボラ銘柄は平均では悪くない)。');
  L.push('固定の区切りは年によって該当割合がずれる(年別の表で確認)。日ごとの相対順位は常に20%を指す。どちらにするかはここで判断する。');
  return L.join('\n');
}
