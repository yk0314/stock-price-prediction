// 保有銘柄の「動く量の見込み」(ATR%)。純粋な計算のみ(D1・KVには触れない)。
//
// 目的: 動きの小さい銘柄に資金が長く拘束されていないかを、画面で確認できるようにする参考表示。
// 売買の判断や、AI評価(BUY/HOLD/SELL)には一切影響しない。
//
// 区分の区切りと「同じ区分の実績」は、過去5年(2021-12〜2026-11)の全銘柄の日足で検証した値
// (scripts/analyze-move-jquants.js / src/moveStudy.js の出力)。
//   ATR% = 直近14日の平均TR ÷ 終値(判定日まで)。区分1=過去5年で最も動かない10%、区分10=最も動く10%。
//   実績は「判定日の翌営業日の始値で買い、5営業日保有した場合」の、保有中の最高値までの上昇率など。
// 検証の結果、区分1(最も動かない10%)は5日以内に+3%まで上がった割合が13%(全体41%)と低く、
// 超過リターンも確認期間でわずかにマイナスだった。区分2以降は、動かない割合が高めでも超過は悪くないため、
// 「動きが小さい」の印は区分1だけに付ける。

export const MOVEMENT_PERIOD = "2021-12〜2026-11";
export const MOVEMENT_HORIZON_DAYS = 5;
export const ATR_PERIOD = 14;

// 区切り(ATR%の小数。探索期間の十分位)。ATR% <= 区切り[k] の最初のkが区分k+1
export const ATR_CUTOFFS = [0.0141, 0.0171, 0.0196, 0.0221, 0.0249, 0.0283, 0.0329, 0.0399, 0.0525];

// 区分ごとの実績(5日保有)。index 0 = 区分1
export const BUCKET_REFERENCE = [
  { upMedianPct: 1.1, dormantPct: 47, reach3Pct: 13, reach5Pct: 3 },
  { upMedianPct: 1.6, dormantPct: 33, reach3Pct: 24, reach5Pct: 8 },
  { upMedianPct: 1.9, dormantPct: 29, reach3Pct: 30, reach5Pct: 11 },
  { upMedianPct: 2.1, dormantPct: 26, reach3Pct: 34, reach5Pct: 14 },
  { upMedianPct: 2.3, dormantPct: 24, reach3Pct: 38, reach5Pct: 17 },
  { upMedianPct: 2.5, dormantPct: 23, reach3Pct: 42, reach5Pct: 21 },
  { upMedianPct: 2.7, dormantPct: 21, reach3Pct: 46, reach5Pct: 25 },
  { upMedianPct: 3.2, dormantPct: 18, reach3Pct: 52, reach5Pct: 31 },
  { upMedianPct: 3.8, dormantPct: 16, reach3Pct: 59, reach5Pct: 39 },
  { upMedianPct: 5.2, dormantPct: 13, reach3Pct: 68, reach5Pct: 52 },
];
export const OVERALL_REFERENCE = { upMedianPct: 2.4, dormantPct: 25, reach3Pct: 41, reach5Pct: 23 };

const isPositive = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * 日付昇順の株価行(high/low/close)から、最新日のATR%(小数。0.012 = 1.2%)を返す。
 * period+1 行(= TRが period 個)がそろい、すべてに有効な high/low/close がなければ null。
 * 最新の period+1 行だけを使う(それより前の行は無視する)。
 */
export function computeAtrPct(rowsAsc, period = ATR_PERIOD) {
  if (!Array.isArray(rowsAsc) || rowsAsc.length < period + 1) return null;
  const rows = rowsAsc.slice(-(period + 1));
  let sum = 0;
  for (let i = 1; i < rows.length; i++) {
    const { high, low } = rows[i];
    const prevClose = rows[i - 1].close;
    if (!isPositive(high) || !isPositive(low) || !isPositive(prevClose)) return null;
    sum += Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  }
  const lastClose = rows[rows.length - 1].close;
  if (!isPositive(lastClose)) return null;
  return sum / period / lastClose;
}

/** ATR%(小数)から区分(1〜10)を返す。区切りちょうどは、動かない側の区分に入る。 */
export function bucketOf(atrFraction) {
  let b = 0;
  while (b < ATR_CUTOFFS.length && atrFraction > ATR_CUTOFFS[b]) b++;
  return b + 1;
}

/**
 * 保有銘柄1つ分の「動く量」。計算できなければ null(画面は何も出さない)。
 * @param {Array<{date:string, high:number, low:number, close:number}>} rowsAsc 日付昇順(直近15行以上)
 */
export function computeMovement(rowsAsc) {
  const atr = computeAtrPct(rowsAsc);
  if (atr === null) return null;
  const bucket = bucketOf(atr);
  const ref = BUCKET_REFERENCE[bucket - 1];
  return {
    atrPct: Math.round(atr * 10000) / 100, // 1.23 = 1.23%
    bucket,
    bucketCount: ATR_CUTOFFS.length + 1,
    lowMovement: bucket === 1,
    asOf: rowsAsc[rowsAsc.length - 1].date ?? null,
    reference: {
      ...ref,
      horizonDays: MOVEMENT_HORIZON_DAYS,
      period: MOVEMENT_PERIOD,
      overallReach3Pct: OVERALL_REFERENCE.reach3Pct,
      overallDormantPct: OVERALL_REFERENCE.dormantPct,
    },
  };
}
