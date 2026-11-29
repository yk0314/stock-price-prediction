// 会社予想(営業利益)の上方修正を「開示の翌営業日の始値で買う」案の現実性チェック。
// 前回(earningsStudy.js)で唯一、探索・確認の両期間を通過した候補について、
//   1) 寄り付きで実際に買えたか(ストップ高に張り付いた銘柄を除くと成績はどう変わるか)
//   2) 修正率の大きさ別・開示種別(修正開示 / 決算短信)・開示時間帯別に、どこで効いているか
// を確かめる。ネットワークには触れない純粋な計算モジュール。
//
// 日足のフラグ(stocks[i].flags[日付]):
//   UL  = その日の高値がストップ高に届いた(終値ではない。J-Quants仕様)
//   LL  = その日の安値がストップ安に届いた
//   OPEN_AT_HIGH = 始値 = 高値(寄り付きより上で一度も約定していない)
//   LOCKED       = 始値=高値=安値=終値(終日同じ値)
//   OPEN_AT_LOW  = 始値 = 安値
//
// 買えなかった可能性の判定(買う日=開示の翌営業日):
//   「寄りがストップ高」= UL かつ OPEN_AT_HIGH   ← 寄り付きがストップ高の値段。個人の成行は約定しにくい
//   「終日張り付き」    = UL かつ LOCKED         ← 最も確実に買えない
//   「ストップ高に届いた日」= UL                  ← 寄りで買えた銘柄も含めて全部除く、最も厳しい下限

import { clusterMean, computeLiquidity, firstIndexAfter, quantileSorted } from './earningsStudy.js';

export const FLAG = { UL: 1, LL: 2, OPEN_AT_HIGH: 4, LOCKED: 8, OPEN_AT_LOW: 16 };

export const REVISION_DEFAULTS = {
  holds: [1, 3, 5, 10],
  costPct: 0.3,
  exploreEnd: '2024-06-30',
  minVa: 50_000_000,
  vaWindow: 20,
  minN: 50, // 通過判定に必要な最小イベント数(各期間)
};

export const VARIANTS = [
  { key: 'all', label: '除外なし(前回と同じ)', ok: () => true },
  { key: 'lock', label: '終日張り付きを除外', ok: (f) => !((f & FLAG.UL) && (f & FLAG.LOCKED)) },
  { key: 'open', label: '寄りがストップ高を除外(現実的)', ok: (f) => !((f & FLAG.UL) && (f & FLAG.OPEN_AT_HIGH)) },
  { key: 'ul', label: 'ストップ高に届いた日を全て除外(最も厳しい)', ok: (f) => !(f & FLAG.UL) },
];

// 修正率の大きさ別(固定の区切り。データから決めない)
export const SIZE_BUCKETS = [
  { key: 'le-10', label: '−10%以下', test: (v) => v <= -0.1 },
  { key: '-10-0', label: '−10%〜0%未満', test: (v) => v > -0.1 && v < 0 },
  { key: 'zero', label: '0%(据え置き)', test: (v) => v === 0 },
  { key: '0-5', label: '0%超〜5%未満', test: (v) => v > 0 && v < 0.05 },
  { key: '5-10', label: '5%〜10%未満', test: (v) => v >= 0.05 && v < 0.1 },
  { key: '10-20', label: '10%〜20%未満', test: (v) => v >= 0.1 && v < 0.2 },
  { key: '20-50', label: '20%〜50%未満', test: (v) => v >= 0.2 && v < 0.5 },
  { key: 'ge50', label: '50%以上', test: (v) => v >= 0.5 },
];

export const TIME_CATS = [
  { key: 'pre', label: '寄付前(〜09:00)' },
  { key: 'intraday', label: '場中(09:00〜15:00)' },
  { key: 'after', label: '引け後(15:00〜)' },
  { key: 'unknown', label: '時刻不明' },
];

function timeCat(t) {
  const s = String(t ?? '').slice(0, 5);
  if (!s) return 'unknown';
  if (s < '09:00') return 'pre';
  if (s < '15:00') return 'intraday';
  return 'after';
}

function computeAllMean(stocks, liq, T, holds) {
  const sum = holds.map(() => new Float64Array(T));
  const cnt = holds.map(() => new Int32Array(T));
  for (let s = 0; s < stocks.length; s++) {
    const open = stocks[s].open;
    for (let hi = 0; hi < holds.length; hi++) {
      const h = holds[hi];
      for (let i = 0; i + h < T; i++) {
        if (!liq[s * T + i]) continue;
        const o0 = open[i];
        const o1 = open[i + h];
        if (!(o0 > 0 && o1 > 0)) continue;
        sum[hi][i] += o1 / o0 - 1;
        cnt[hi][i]++;
      }
    }
  }
  return holds.map((_, hi) => {
    const a = new Float64Array(T).fill(NaN);
    for (let i = 0; i < T; i++) if (cnt[hi][i] >= 50) a[i] = sum[hi][i] / cnt[hi][i];
    return a;
  });
}

// 検証に共通する前処理: 流動性・市場平均・予想修正イベント・保有日数ごとの成績
export function prepareRevisionRecs(dataset, o) {
  const { days, stocks, events } = dataset;
  const T = days.length;
  const holds = o.holds;
  const isExplore = (i) => days[i] <= o.exploreEnd;

  const liq = computeLiquidity(stocks, T, o);
  const allMean = computeAllMean(stocks, liq, T, holds);
  const codeIdx = new Map();
  stocks.forEach((st, s) => codeIdx.set(st.code, s));
  const hasFlags = stocks.some((st) => st.flags);

  // 予想修正率が取れたイベント
  const evs = [];
  for (const e of events) {
    if (e.signals.revOP === null || e.signals.revOP === undefined) continue;
    const s = codeIdx.get(e.code);
    if (s === undefined) continue;
    const entry = firstIndexAfter(days, e.date);
    if (entry >= T) continue;
    evs.push({ e, s, entry, v: e.signals.revOP, cat: timeCat(e.time) });
  }

  // 「上位20%」の区切り値: 前回と同じ定義(探索期間のイベントの80%点)
  const exploreVals = evs.filter((x) => isExplore(x.entry)).map((x) => x.v).sort((a, b) => a - b);
  const p80 = exploreVals.length >= 100 ? quantileSorted(exploreVals, 0.8) : null;

  // 各保有日数ごとのイベント成績
  const recs = holds.map(() => []);
  for (const x of evs) {
    const st = stocks[x.s];
    for (let hi = 0; hi < holds.length; hi++) {
      const h = holds[hi];
      if (x.entry + h >= T) continue;
      if (!liq[x.s * T + x.entry]) continue;
      const o0 = st.open[x.entry];
      const o1 = st.open[x.entry + h];
      if (!(o0 > 0 && o1 > 0)) continue;
      const m = allMean[hi][x.entry];
      if (!Number.isFinite(m)) continue;
      const ret = o1 / o0 - 1;
      recs[hi].push({
        ...x,
        ret,
        ex: ret - m,
        f: st.flags ? st.flags[x.entry] : 0,
        fx: st.flags ? st.flags[x.entry + h] : 0, // 売る日のフラグ
      });
    }
  }

  return { days, stocks, T, holds, isExplore, liq, allMean, evs, p80, hasFlags, recs };
}

export function runRevisionStudy(dataset, options = {}) {
  const o = { ...REVISION_DEFAULTS, ...options };
  const { days, stocks, T, holds, isExplore, evs, p80, hasFlags, recs } = prepareRevisionRecs(dataset, o);
  const cost = o.costPct / 100;

  const GROUPS = [
    { key: 'top20', label: p80 === null ? '上位20%(省略)' : `修正率の上位20%(> ${(p80 * 100).toFixed(1)}%)`, test: (v) => p80 !== null && v > p80 },
    { key: 'ge10', label: '修正率 +10%以上', test: (v) => v >= 0.1 },
    { key: 'ge30', label: '修正率 +30%以上', test: (v) => v >= 0.3 },
  ];

  const cm = (rows) =>
    clusterMean(
      rows.map((r) => r.ex),
      rows.map((r) => r.entry),
    );
  const periodRows = (rows, p) => rows.filter((r) => isExplore(r.entry) === (p === 'explore'));
  const exitBlocked = (rows) =>
    rows.length ? rows.filter((r) => (r.fx & FLAG.LL) && (r.fx & FLAG.OPEN_AT_LOW)).length / rows.length : NaN;

  // ------------------------------------------------ 1) 買えたか(除外の影響)
  const feasibility = {};
  for (const g of GROUPS) {
    feasibility[g.key] = { label: g.label, variants: {} };
    for (const v of VARIANTS) {
      feasibility[g.key].variants[v.key] = {};
      for (let hi = 0; hi < holds.length; hi++) {
        const h = holds[hi];
        const base = recs[hi].filter((r) => g.test(r.v));
        const rows = base.filter((r) => v.ok(r.f));
        const out = {};
        for (const p of ['explore', 'confirm']) {
          const rp = periodRows(rows, p);
          out[p] = { n: rp.length, ex: cm(rp), exitBlocked: exitBlocked(rp) };
          out[p].removedShare = (() => {
            const bp = periodRows(base, p);
            return bp.length ? 1 - rp.length / bp.length : NaN;
          })();
        }
        out.pass =
          out.explore.n >= o.minN && out.confirm.n >= o.minN && out.explore.ex.lo > 0 && out.confirm.ex.lo > 0;
        feasibility[g.key].variants[v.key][h] = out;
      }
    }
  }

  // ------------------------------------------------ 2) 修正率の大きさ別(「寄りがストップ高を除外」)
  const openOk = VARIANTS.find((v) => v.key === 'open').ok;
  const size = {};
  for (let hi = 0; hi < holds.length; hi++) {
    const h = holds[hi];
    size[h] = {};
    for (const b of SIZE_BUCKETS) {
      const rows = recs[hi].filter((r) => b.test(r.v) && openOk(r.f));
      size[h][b.key] = {
        explore: { n: periodRows(rows, 'explore').length, ex: cm(periodRows(rows, 'explore')) },
        confirm: { n: periodRows(rows, 'confirm').length, ex: cm(periodRows(rows, 'confirm')) },
      };
    }
  }

  // ------------------------------------------------ 3) 開示種別・時間帯別(上位20%・「寄りがストップ高を除外」)
  const timing = {};
  const top = GROUPS[0];
  const splits = [
    { key: 'cls:REV', label: '業績予想の修正開示', test: (r) => r.e.cls === 'REV' },
    { key: 'cls:FS', label: '決算短信(に含まれる予想変更)', test: (r) => r.e.cls === 'FS' },
    ...TIME_CATS.map((c) => ({ key: `time:${c.key}`, label: `開示時間帯 ${c.label}`, test: (r) => r.cat === c.key })),
  ];
  for (let hi = 0; hi < holds.length; hi++) {
    const h = holds[hi];
    timing[h] = {};
    for (const sp of splits) {
      const rows = recs[hi].filter((r) => top.test(r.v) && openOk(r.f) && sp.test(r));
      timing[h][sp.key] = {
        label: sp.label,
        explore: { n: periodRows(rows, 'explore').length, ex: cm(periodRows(rows, 'explore')) },
        confirm: { n: periodRows(rows, 'confirm').length, ex: cm(periodRows(rows, 'confirm')) },
      };
    }
  }

  // 買う日のストップ高の割合(上位20%、全体)
  const limitShare = {};
  for (let hi = 0; hi < holds.length; hi++) {
    const h = holds[hi];
    const rows = recs[hi].filter((r) => top.test(r.v));
    limitShare[h] = {};
    for (const p of ['explore', 'confirm']) {
      const rp = periodRows(rows, p);
      const n = rp.length || NaN;
      limitShare[h][p] = {
        n: rp.length,
        openUL: rp.filter((r) => (r.f & FLAG.UL) && (r.f & FLAG.OPEN_AT_HIGH)).length / n,
        locked: rp.filter((r) => (r.f & FLAG.UL) && (r.f & FLAG.LOCKED)).length / n,
        ul: rp.filter((r) => r.f & FLAG.UL).length / n,
      };
    }
  }

  return {
    meta: {
      firstDay: days[0],
      lastDay: days[T - 1],
      days: T,
      stocks: stocks.length,
      revisionEvents: evs.length,
      p80,
      hasFlags,
      options: o,
    },
    groups: GROUPS.map((g) => ({ key: g.key, label: g.label })),
    feasibility,
    size,
    timing,
    limitShare,
  };
}

// ---------------------------------------------------------------- 表示
const pct = (v, d = 2) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : 'n/a');
const share = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : 'n/a');
const ci = (r) => (r && r.n ? `${pct(r.mean)}[${pct(r.lo)},${pct(r.hi)}]` : 'n/a');

export function formatRevisionReport(res) {
  const L = [];
  const m = res.meta;
  const o = m.options;
  L.push('=== 上方修正(会社予想・営業利益)を翌営業日の始値で買う案の現実性チェック ===');
  L.push(
    `期間 ${m.firstDay} 〜 ${m.lastDay} / ${m.days}営業日 / ${m.stocks}銘柄 / 予想修正率が取れたイベント${m.revisionEvents}件 / 探索 〜${o.exploreEnd}・確認 それ以降 / 往復コスト${o.costPct}% / 流動性 直前${o.vaWindow}日の平均売買代金≥${(o.minVa / 1e6).toFixed(0)}百万円`,
  );
  if (!m.hasFlags) {
    L.push('※ 日足にストップ高などのフラグが無いため、除外の影響は測れていません(取得し直してください)。');
  }
  L.push('超過リターン = 買値(翌営業日の始値)から h日後の始値までの値上がり − 同じ日の流動性ある全銘柄の平均。区間は同じ日に入るイベントをまとめた95%区間');
  L.push('UL = その日の高値がストップ高に届いた日(終値ではない)。「寄りがストップ高」= UL かつ 始値=高値。「通過」= 探索・確認の両期間で区間の下限が0より上');
  L.push('');

  L.push('--- 0. 買う日の様子(上位20%の修正イベント) ---');
  for (const h of [o.holds[0]]) {
    for (const p of ['explore', 'confirm']) {
      const s = res.limitShare[h][p];
      L.push(
        `  ${p === 'explore' ? '探索' : '確認'}(n=${s.n}): 寄りがストップ高 ${share(s.openUL)} / 終日張り付き ${share(s.locked)} / 高値がストップ高に届いた ${share(s.ul)}`,
      );
    }
  }
  L.push('');

  L.push('--- 1. 買えなかった銘柄を除くと成績はどうなるか ---');
  L.push('各行: 通過 / 探索 超過[区間](n) / 確認 超過[区間](n) / 確認のコスト後の超過 / 確認で除いた割合 / 売る日の寄りがストップ安だった割合(確認)');
  for (const g of res.groups) {
    const variants = g.key === 'top20' ? VARIANTS : VARIANTS.filter((v) => v.key === 'all' || v.key === 'open');
    L.push(`# ${g.label}`);
    for (const v of variants) {
      L.push(`  [${v.label}]`);
      for (const h of o.holds) {
        const r = res.feasibility[g.key].variants[v.key][h];
        L.push(
          `    ${h}日 ${r.pass ? '★' : ' '} 探索${ci(r.explore.ex)}(n=${r.explore.n}) 確認${ci(r.confirm.ex)}(n=${r.confirm.n}) コスト後${pct(r.confirm.ex.mean - o.costPct / 100)} 除外${share(r.confirm.removedShare)} 売れない恐れ${share(r.confirm.exitBlocked)}`,
        );
      }
    }
  }
  L.push('');

  L.push('--- 2. 修正率の大きさ別(「寄りがストップ高を除外」) ---');
  for (const h of o.holds) {
    L.push(`[${h}日]`);
    for (const b of SIZE_BUCKETS) {
      const r = res.size[h][b.key];
      L.push(`  ${b.label.padEnd(10, '　')} 探索${ci(r.explore.ex)}(n=${r.explore.n}) 確認${ci(r.confirm.ex)}(n=${r.confirm.n})`);
    }
  }
  L.push('');

  L.push('--- 3. 開示種別・開示時間帯別(上位20%・「寄りがストップ高を除外」) ---');
  for (const h of o.holds) {
    L.push(`[${h}日]`);
    for (const [k, r] of Object.entries(res.timing[h])) {
      L.push(`  ${r.label.padEnd(16, '　')} 探索${ci(r.explore.ex)}(n=${r.explore.n}) 確認${ci(r.confirm.ex)}(n=${r.confirm.n})`);
    }
  }
  L.push('');
  L.push('注意: 始値で買えたかは日足だけでは確定できません(板・約定数量は不明)。「寄りがストップ高を除外」は現実寄りの目安、「ストップ高に届いた日を全て除外」は下限の目安です。');
  L.push('売る日の寄りがストップ安(売れない)恐れは参考値で、成績には反映していません。');
  return L.join('\n');
}
