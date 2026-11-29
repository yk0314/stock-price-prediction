// 上方修正の候補ルールを「先に固定」して、年ごとに安定しているかを確かめる。
//
// 前回の現実性チェックで、結果を見てから見つけた2つの仮説:
//   A: 小幅な上方修正(修正率 0%超〜10%未満)
//   B: 場中(09:00〜15:00)に開示された上方修正
// ここではルールを下の定義で固定し、年ごとの成績・コスト増の影響・2つの重なりを見る。
// すべて「寄りがストップ高(UL かつ 始値=高値)」の日は買えないものとして除いた成績。
//
// 注意: 探索期間と確認期間の両方を見たあとでルールを決めているため、ここでの年別の安定は
// 本当の意味での未知データの検証ではない。確定には、これから出る新しいデータでの検証が必要。

import { clusterMean } from './earningsStudy.js';
import { FLAG, prepareRevisionRecs, REVISION_DEFAULTS } from './revisionStudy.js';

export const RULE_DEFAULTS = {
  ...REVISION_DEFAULTS,
  holds: [3, 5, 10],
  minYearN: 30, // 年別に表示・判定する最小イベント数
  extraCostPct: 0.6, // コストを増やした場合(寄りのずれなどを見込む)
};

const openOk = (f) => !((f & FLAG.UL) && (f & FLAG.OPEN_AT_HIGH));
const small = (v) => v > 0 && v < 0.1;
const large = (v) => v >= 0.1;
const intraday = (r) => r.cat === 'intraday';

export const RULES = [
  { key: 'A', label: 'A: 小幅な上方修正(0%超〜10%未満)', test: (r) => small(r.v), primary: true },
  { key: 'B', label: 'B: 場中(09:00〜15:00)に開示された上方修正(0%超)', test: (r) => r.v > 0 && intraday(r), primary: true },
  { key: 'AB', label: 'AかつB: 小幅 × 場中', test: (r) => small(r.v) && intraday(r), primary: true },
  { key: 'A_off', label: '(診断) 小幅 × 場中以外', test: (r) => small(r.v) && !intraday(r), primary: false },
  { key: 'B_large', label: '(診断) +10%以上 × 場中', test: (r) => large(r.v) && intraday(r), primary: false },
  { key: 'large_off', label: '(診断) +10%以上 × 場中以外', test: (r) => large(r.v) && !intraday(r), primary: false },
];

export function runRuleCheck(dataset, options = {}) {
  const o = { ...RULE_DEFAULTS, ...options };
  const prep = prepareRevisionRecs(dataset, o);
  const { days, holds, isExplore, recs, hasFlags, evs } = prep;
  const cost = o.costPct / 100;
  const extra = o.extraCostPct / 100;

  const cm = (rows) =>
    clusterMean(
      rows.map((r) => r.ex),
      rows.map((r) => r.entry),
    );
  const years = [...new Set(days.map((d) => d.slice(0, 4)))].sort();

  const out = {};
  for (const rule of RULES) {
    out[rule.key] = { label: rule.label, primary: rule.primary, byHold: {} };
    for (let hi = 0; hi < holds.length; hi++) {
      const h = holds[hi];
      const rows = recs[hi].filter((r) => rule.test(r) && openOk(r.f));
      const ex = rows.filter((r) => isExplore(r.entry));
      const cf = rows.filter((r) => !isExplore(r.entry));
      const all = cm(rows);
      const byYear = {};
      let pos = 0;
      let tot = 0;
      for (const y of years) {
        const ry = rows.filter((r) => days[r.entry].startsWith(y));
        if (ry.length < o.minYearN) {
          byYear[y] = { n: ry.length, mean: NaN, shown: false };
          continue;
        }
        const c = cm(ry);
        byYear[y] = { n: ry.length, mean: c.mean, lo: c.lo, hi: c.hi, shown: true };
        tot++;
        if (c.mean > 0) pos++;
      }
      out[rule.key].byHold[h] = {
        all,
        explore: cm(ex),
        confirm: cm(cf),
        net: all.mean - cost,
        netExtra: all.mean - extra,
        years: byYear,
        yearsPositive: pos,
        yearsTotal: tot,
        perYearN: rows.length / Math.max(1, years.length),
      };
    }
  }
  return {
    meta: {
      firstDay: days[0],
      lastDay: days[days.length - 1],
      days: days.length,
      stocks: dataset.stocks.length,
      revisionEvents: evs.length,
      hasFlags,
      years,
      options: o,
    },
    rules: out,
  };
}

const pct = (v, d = 2) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : 'n/a');
const ci = (r) => (r && r.n ? `${pct(r.mean)}[${pct(r.lo)},${pct(r.hi)}]` : 'n/a');

export function formatRuleReport(res) {
  const L = [];
  const m = res.meta;
  const o = m.options;
  L.push('=== 上方修正ルールの固定と年別の安定性チェック ===');
  L.push(
    `期間 ${m.firstDay} 〜 ${m.lastDay} / ${m.days}営業日 / ${m.stocks}銘柄 / 予想修正率が取れたイベント${m.revisionEvents}件 / 探索 〜${o.exploreEnd}・確認 それ以降 / 流動性 直前${o.vaWindow}日の平均売買代金≥${(o.minVa / 1e6).toFixed(0)}百万円`,
  );
  L.push('買い=開示の翌営業日の始値(寄りがストップ高の日は除外)、売り=h日後の始値。超過リターン=市場平均との差。区間は同じ日に入るイベントをまとめた95%区間');
  L.push(`コスト後 = 超過 − 往復コスト(${o.costPct}%)。コスト大 = 超過 − ${o.extraCostPct}%(寄りのずれなどを見込む)。年は ${o.minYearN}件以上ある年だけ表示`);
  if (!m.hasFlags) L.push('※ 日足にストップ高フラグが無いため、除外は行われていません(取得し直してください)。');
  L.push('注意: ルールは探索・確認の両期間を見たあとに決めた仮説です。年別の安定は、未知データでの検証ではありません。');
  L.push('');
  for (const rule of RULES) {
    const r = res.rules[rule.key];
    L.push(`# ${r.label}`);
    for (const h of o.holds) {
      const x = r.byHold[h];
      L.push(
        `  ${h}日: 全期間${ci(x.all)}(n=${x.all.n}, 年平均${x.perYearN.toFixed(0)}件) 探索${pct(x.explore.mean)}(n=${x.explore.n}) 確認${pct(x.confirm.mean)}(n=${x.confirm.n}) コスト後${pct(x.net)} コスト大${pct(x.netExtra)}`,
      );
      const ys = m.years
        .map((y) => {
          const v = x.years[y];
          return v.shown ? `${y} ${pct(v.mean)}(n=${v.n})` : `${y} -(n=${v.n})`;
        })
        .join(' / ');
      L.push(`        年別: ${ys} / 正の年 ${x.yearsPositive}/${x.yearsTotal}`);
    }
  }
  L.push('');
  L.push('見方: 診断の3行(A_off など)で、効果が「小幅」「場中」のどちらに宿っているかが分かります。');
  L.push('AB・A・B のどれも、コスト大でも超過がプラスで、正の年が大半なら、新しいデータでの追跡検証に進む価値があります。');
  return L.join('\n');
}
