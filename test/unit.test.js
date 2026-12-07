// 依存パッケージなしの簡易テストランナー。node --test の代わりに素朴なassertで実装。
// GitHub Actionsでも `node test/unit.test.js` で実行できる。

import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { resolveCutoffDate, isOnOrBeforeCutoff, jstDateString } from "../src/cutoff.js";
import { normalizeRawRow, normalizeRawRows, groupByCode } from "../src/normalize.js";
import { computeFeatures, computeFeaturesForAll } from "../src/features.js";
import { sma, ema, rsi, macd, bollingerBands, atr } from "../src/indicators.js";
import { computeMarketFeatures, computeRelativeStrength } from "../src/market.js";
import {
  normalizeFinancialRow,
  selectLatestAvailableFinancials,
  buildAvailableFinancialsByCode,
} from "../src/financials.js";
import { screenToPool, selectGeminiCandidates, computeScreeningScore } from "../src/screening.js";
import { evaluatePrediction, summarizeHitRateByScoreBand } from "../src/backtest.js";
import {
  pearsonCorrelation,
  computeQuantileBands,
  summarizeByBand,
  topNByDate,
} from "../src/analysis.js";
import { listCandidateDates, JQuantsClient, JQuantsApiError } from "../src/jquants.js";

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log("[test] cutoff.js");
await test("手動指定のcutoffDateがそのまま使われる", () => {
  const { cutoffDate, source } = resolveCutoffDate("2026-06-01", new Date("2026-09-03"));
  assert.equal(cutoffDate, "2026-06-01");
  assert.equal(source, "manual");
});
await test("未指定時は「実行日 - JQUANTS_DELAY_DAYS」(後方互換)。有料プランの既定は0で、遅延を仮定しない", () => {
  const now = new Date("2026-09-03T00:00:00Z");
  assert.equal(config.JQUANTS_DELAY_DAYS, 0); // 無料プランの12週間遅延(90日)の固定値は撤廃した
  const byDefault = resolveCutoffDate(undefined, now);
  assert.equal(byDefault.cutoffDate, "2026-09-03");
  assert.equal(byDefault.source, "auto");
  // 無料プランで運用する場合の互換: 設定値(JQUANTS_DELAY_DAYS)の分だけさかのぼる
  const original = config.JQUANTS_DELAY_DAYS;
  config.JQUANTS_DELAY_DAYS = 90;
  try {
    assert.equal(resolveCutoffDate(undefined, now).cutoffDate, "2026-06-05");
  } finally {
    config.JQUANTS_DELAY_DAYS = original;
  }
});
await test("不正な形式はエラーになる", () => {
  assert.throws(() => resolveCutoffDate("not-a-date"));
});
await test("isOnOrBeforeCutoff の境界値", () => {
  assert.equal(isOnOrBeforeCutoff("2026-06-01", "2026-06-01"), true);
  assert.equal(isOnOrBeforeCutoff("2026-06-02", "2026-06-01"), false);
  assert.equal(isOnOrBeforeCutoff("2026-05-31", "2026-06-01"), true);
});

console.log("[test] jquants.js (listCandidateDates)");
await test("土日を除外した日付リストが生成される（2026-06-01は月曜）", () => {
  const dates = listCandidateDates("2026-06-01", "2026-06-07");
  // 2026-06-01(月)〜06-05(金) が対象、06-06(土)・06-07(日)は除外
  assert.deepEqual(dates, [
    "2026-06-01",
    "2026-06-02",
    "2026-06-03",
    "2026-06-04",
    "2026-06-05",
  ]);
});

console.log("[test] jquants.js (エラー区別・伝播)");
await test("正常な0件レスポンス(HTTP 200, data:[])はエラーにならない", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response(JSON.stringify({ data: [] }), { status: 200 });
  try {
    const client = new JQuantsClient("dummy-key");
    const rows = await client.fetchDailyQuotesForDate("20260601", "2026-06-01");
    assert.deepEqual(rows, []);
  } finally {
    global.fetch = originalFetch;
  }
});
await test("APIエラー(500)はJQuantsApiErrorとしてfetchDailyQuotesBulkForDateRangeまで伝播し、握りつぶされない", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response("internal error", { status: 500 });
  try {
    const client = new JQuantsClient("dummy-key");
    await assert.rejects(
      () => client.fetchDailyQuotesBulkForDateRange("2026-06-01", "2026-06-01"),
      JQuantsApiError
    );
  } finally {
    global.fetch = originalFetch;
  }
});
await test("429は設定回数まで待機して再試行し、それでも解消しなければJQuantsApiErrorとして伝播する", async () => {
  const originalFetch = global.fetch;
  const originalRetryConfig = { ...config.JQUANTS_RETRY };
  config.JQUANTS_RETRY.maxRetriesOn429 = 2;
  config.JQUANTS_RETRY.retryBackoffMs = 1; // テストなので待機時間は最小に
  let callCount = 0;
  global.fetch = async () => {
    callCount++;
    return new Response("rate limited", { status: 429 });
  };
  try {
    const client = new JQuantsClient("dummy-key");
    await assert.rejects(
      () => client.fetchDailyQuotesForDate("20260601", "2026-06-01"),
      JQuantsApiError
    );
    // maxRetriesOn429=2 なので、初回+リトライ2回=合計3回呼ばれるはず
    assert.equal(callCount, 3);
  } finally {
    global.fetch = originalFetch;
    Object.assign(config.JQUANTS_RETRY, originalRetryConfig);
  }
});
await test("429が数回発生しても、その後成功すればエラーにならない", async () => {
  const originalFetch = global.fetch;
  const originalRetryConfig = { ...config.JQUANTS_RETRY };
  config.JQUANTS_RETRY.maxRetriesOn429 = 3;
  config.JQUANTS_RETRY.retryBackoffMs = 1;
  let callCount = 0;
  global.fetch = async () => {
    callCount++;
    if (callCount < 3) {
      return new Response("rate limited", { status: 429 });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  try {
    const client = new JQuantsClient("dummy-key");
    const rows = await client.fetchDailyQuotesForDate("20260601", "2026-06-01");
    assert.deepEqual(rows, []);
    assert.equal(callCount, 3); // 2回失敗して3回目で成功
  } finally {
    global.fetch = originalFetch;
    Object.assign(config.JQUANTS_RETRY, originalRetryConfig);
  }
});

console.log("[test] normalize.js");
await test("正規化: 標準カラム名 + 5桁コードは4桁化される", () => {
  const row = normalizeRawRow({ Code: "72030", Date: "20260601", Close: 1234.5, Volume: 100000 });
  assert.deepEqual(row, {
    code: "7203",
    date: "2026-06-01",
    close: 1234.5,
    high: null,
    low: null,
    volume: 100000,
  });
});
await test("正規化: 5桁目が0以外のコードはそのまま維持される", () => {
  const row = normalizeRawRow({ Code: "72035", Date: "20260601", Close: 100, Volume: 10 });
  assert.equal(row.code, "72035");
});
await test("正規化: 短縮カラム名(V2想定)", () => {
  const row = normalizeRawRow({ code: "72030", date: "2026-06-01", C: 1000, Vo: 500 });
  assert.deepEqual(row, {
    code: "7203",
    date: "2026-06-01",
    close: 1000,
    high: null,
    low: null,
    volume: 500,
  });
});
await test("正規化: 必須項目欠損時はnull", () => {
  assert.equal(normalizeRawRow({ Code: "72030" }), null);
});
await test("正規化: フォールバック候補(AdjustmentClose)が存在する場合は生のCloseより優先される", () => {
  const row = normalizeRawRow({
    Code: "99840",
    Date: "20260105",
    Close: 500,
    AdjustmentClose: 2000,
    Volume: 1000000,
    AdjustmentVolume: 250000,
  });
  assert.equal(row.close, 2000);
  assert.equal(row.volume, 250000);
});
await test("正規化: 実データで確認した本物のキー名(AdjC等)を最優先で使う（株式分割対策の核心）", () => {
  // 2026-09、9984(ソフトバンクグループ)の実データで確認した本物のレスポンス形式。
  // 2025-12-29に4分割(AdjFactor:0.25)があり、生のC(終値)は前日比で不連続な値になるが、
  // AdjC(調整後終値)は連続している。必ずAdjCが優先して使われることを保証する。
  const dayBeforeSplit = normalizeRawRow({
    Code: "99840",
    Date: "20251226",
    C: 17800, // 生の終値（分割前の水準）
    AdjC: 4450, // 分割調整後（連続）
    H: 18000,
    AdjH: 4500,
    L: 17540,
    AdjL: 4385,
    Vo: 12582200,
    AdjVo: 50328800,
  });
  const daySplitEffective = normalizeRawRow({
    Code: "99840",
    Date: "20251229",
    C: 4485, // 生の終値（分割後の水準。前日比-75%という不連続値になってしまう）
    AdjC: 4485, // 分割調整後（前日から連続）
    H: 4544,
    AdjH: 4544,
    L: 4332,
    AdjL: 4332,
    Vo: 52884600,
    AdjVo: 52884600,
  });
  assert.equal(dayBeforeSplit.close, 4450);
  assert.equal(daySplitEffective.close, 4485);
  // AdjCを使えば連続的（生のCを使った場合の-75%のような不連続がない）
  const pctChange = ((daySplitEffective.close - dayBeforeSplit.close) / dayBeforeSplit.close) * 100;
  assert.ok(Math.abs(pctChange) < 5, `連続しているはずが${pctChange}%の不連続な変化になっている`);
});
await test("正規化: 候補が無ければ生のCloseにフォールバックする", () => {
  const row = normalizeRawRow({ Code: "72030", Date: "20260601", Close: 1234.5, Volume: 100000 });
  assert.equal(row.close, 1234.5);
});
await test("groupByCode: 銘柄ごとにグルーピングし日付昇順にソートする", () => {
  const rows = normalizeRawRows([
    { Code: "10000", Date: "20260103", Close: 3, Volume: 10 },
    { Code: "10000", Date: "20260101", Close: 1, Volume: 10 },
    { Code: "20000", Date: "20260101", Close: 5, Volume: 10 },
    { Code: "10000", Date: "20260102", Close: 2, Volume: 10 },
  ]);
  const grouped = groupByCode(rows);
  assert.deepEqual(
    grouped.get("1000").map((r) => r.date),
    ["2026-01-01", "2026-01-02", "2026-01-03"]
  );
  assert.equal(grouped.get("2000").length, 1);
});

console.log("[test] features.js");
function makeDateSeq(n, startDay = 1) {
  const dates = [];
  let day = startDay;
  let month = 5;
  for (let i = 0; i < n; i++) {
    dates.push(`2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
    day++;
    if (day > 28) {
      day = 1;
      month++;
    }
  }
  return dates;
}
await test(`computeFeatures: 必要点数(${config.FEATURE_LOOKBACK_TRADING_DAYS}+1)未満はnull`, () => {
  const n = config.FEATURE_LOOKBACK_TRADING_DAYS; // 1点足りない
  const dates = makeDateSeq(n);
  const rows = dates.map((date, i) => ({ date, close: 1000 + i * 5, volume: 100000 + i * 100 }));
  assert.equal(computeFeatures("X", rows), null);
});
await test("computeFeatures: 必要点数ぴったりあれば正しく計算される（オフバイワン検証）", () => {
  const n = config.FEATURE_LOOKBACK_TRADING_DAYS + 1;
  const dates = makeDateSeq(n);
  const rows = dates.map((date, i) => ({ date, close: 1000 + i * 5, volume: 100000 + i * 100 }));
  const f = computeFeatures("X", rows);
  const latest = rows[rows.length - 1];
  const d20 = rows[rows.length - 1 - config.FEATURE_LOOKBACK_TRADING_DAYS];
  const d5 = rows[rows.length - 6];
  const d1 = rows[rows.length - 2];
  assert.equal(f.code, "X");
  assert.equal(f.dataAsOf, latest.date);
  assert.equal(f.price, latest.close);
  // priceChange20dは「config.FEATURE_LOOKBACK_TRADING_DAYS営業日前」との比較であるべき（オフバイワン修正の検証）
  assert.ok(Math.abs(f.priceChange20d - ((latest.close - d20.close) / d20.close) * 100) < 1e-9);
  assert.ok(Math.abs(f.priceChange5d - ((latest.close - d5.close) / d5.close) * 100) < 1e-9);
  assert.ok(Math.abs(f.priceChange1d - ((latest.close - d1.close) / d1.close) * 100) < 1e-9);
  // データ点数が config.FEATURE_LOOKBACK_TRADING_DAYS+1 点の場合に計算可能な指標
  // （SMA20/RSI14/BB20は必要データ数20〜21を常に満たす）
  assert.ok(f.sma20 !== null);
  assert.ok(f.rsi14 !== null);
  assert.ok(f.bbUpper !== null);
  assert.ok(!Number.isNaN(f.sma20) && Number.isFinite(f.sma20));
  // MACD(12,26,9)は最低35点、EMA26は最低26点必要。
  // 現在の設定(config.FEATURE_LOOKBACK_TRADING_DAYS+1点)がそれを満たすかどうかで期待値を動的に判定する
  // （設定値が将来変わってもテストが追従できるようにするため）。
  const totalPoints = config.FEATURE_LOOKBACK_TRADING_DAYS + 1;
  if (totalPoints >= 35) {
    assert.ok(f.macd !== null, `${totalPoints}点あるためMACDは計算されるはず`);
    assert.ok(f.macdSignal !== null);
  } else {
    assert.equal(f.macd, null, `${totalPoints}点しかないためMACDはnullのはず`);
    assert.equal(f.macdSignal, null);
  }
  if (totalPoints >= 26) {
    assert.ok(f.ema26 !== null, `${totalPoints}点あるためEMA26は計算されるはず`);
  } else {
    assert.equal(f.ema26, null, `${totalPoints}点しかないためEMA26はnullのはず`);
  }
});
await test("computeFeaturesForAll: Mapを渡すと配列で返る", () => {
  const n = config.FEATURE_LOOKBACK_TRADING_DAYS + 1;
  const dates = makeDateSeq(n);
  const rows = dates.map((date, i) => ({ date, close: 100 + i, volume: 1000 }));
  const grouped = new Map([["A", rows], ["B", [{ date: "2026-05-01", close: 1, volume: 1 }]]]);
  const features = computeFeaturesForAll(grouped);
  assert.equal(features.length, 1); // Bはデータ不足で除外される
  assert.equal(features[0].code, "A");
});
await test("computeFeatures: 渡された配列の最後の日付だけをdataAsOfとして使う（cutoffDateフィルタは呼び出し側の責務であることの確認）", () => {
  // features.js自体は日付を見て自律的にフィルタしているわけではなく、
  // 「渡された配列の末尾を最新（=cutoffDate時点）として扱う」だけである。
  // つまりcutoffDateより後のデータを混入させないためには、
  // 呼び出し側(jquants.js/cutoff.js)で事前にフィルタしておくことが必須であり、
  // それが正しく行われていることは cutoff.js / jquants.js 側のテストで別途確認している。
  const n = config.FEATURE_LOOKBACK_TRADING_DAYS + 1;
  const dates = makeDateSeq(n);
  const rows = dates.map((date, i) => ({ date, close: 1000 + i, volume: 1000 }));
  const f = computeFeatures("X", rows);
  assert.equal(f.dataAsOf, rows[rows.length - 1].date);
});
await test("computeFeatures: 計算結果にNaN/Infinityが含まれない", () => {
  const n = config.FEATURE_LOOKBACK_TRADING_DAYS + 1;
  const dates = makeDateSeq(n);
  // 出来高0や価格が一定など、ゼロ割りが起きやすいエッジケースを含める
  const rows = dates.map((date, i) => ({ date, close: 1000, volume: 0 }));
  const f = computeFeatures("X", rows);
  for (const [key, value] of Object.entries(f)) {
    if (typeof value === "number") {
      assert.ok(
        Number.isFinite(value),
        `${key} が NaN または Infinity になっている: ${value}`
      );
    }
  }
});

console.log("[test] indicators.js");
await test("sma: 期間未満はnull、十分あれば平均値を返す", () => {
  assert.equal(sma([1, 2], 3), null);
  assert.equal(sma([1, 2, 3, 4, 5], 5), 3);
});
await test("ema: 単調増加列で直近値に近い値を返す", () => {
  const values = Array.from({ length: 30 }, (_, i) => 100 + i);
  const result = ema(values, 12);
  assert.ok(result > 100 && result < 130);
});
await test("rsi: 一貫して上昇し続ける場合は100に近い", () => {
  const closes = Array.from({ length: 20 }, (_, i) => 100 + i);
  const result = rsi(closes, 14);
  assert.equal(result, 100); // 一度も下落していないため
});
await test("rsi: データ不足はnull", () => {
  assert.equal(rsi([1, 2, 3], 14), null);
});
await test("macd: データ不足(35点未満)はnull", () => {
  const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
  assert.equal(macd(closes), null);
});
await test("macd: 十分なデータがあれば値を返す", () => {
  const closes = Array.from({ length: 41 }, (_, i) => 100 + i * 0.5);
  const result = macd(closes);
  assert.ok(result !== null);
  assert.ok(typeof result.macd === "number");
  assert.ok(typeof result.histogram === "number");
});
await test("bollingerBands: 一定値の系列では上下限=中央値", () => {
  const closes = Array(20).fill(100);
  const bb = bollingerBands(closes, 20, 2);
  assert.equal(bb.upper, 100);
  assert.equal(bb.lower, 100);
  assert.equal(bb.middle, 100);
});
await test("atr: high/lowが無い場合は終値の変動幅で近似する", () => {
  const rows = Array.from({ length: 15 }, (_, i) => ({ close: 100 + (i % 2 === 0 ? 1 : -1), high: null, low: null }));
  const result = atr(rows, 14);
  assert.ok(result !== null && result > 0);
});

console.log("[test] market.js");
await test("computeMarketFeatures: データ不足はnull", () => {
  const rows = [{ date: "2026-06-01", close: 2000 }];
  const result = computeMarketFeatures(rows, 20);
  assert.equal(result.topixChangeNd, null);
});
await test("computeMarketFeatures: 20営業日騰落率を計算する", () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({
    date: `d${i}`,
    close: 2000 + i * 10,
  }));
  const result = computeMarketFeatures(rows, 20);
  assert.ok(Math.abs(result.topixChangeNd - ((2200 - 2000) / 2000) * 100) < 1e-9);
});
await test("computeRelativeStrength: 銘柄がTOPIXをアウトパフォームしていれば正の値", () => {
  assert.equal(computeRelativeStrength(15, 5), 10);
  assert.equal(computeRelativeStrength(null, 5), null);
  assert.equal(computeRelativeStrength(15, null), null);
});

console.log("[test] financials.js");
await test("normalizeFinancialRow: 標準的なキー名を正規化する", () => {
  const row = normalizeFinancialRow({
    Code: "72030",
    DiscDate: "2026-05-13",
    DiscTime: "15:00",
    NetSales: "1000000",
    OperatingProfit: "50000",
    Profit: "30000",
  });
  assert.equal(row.code, "72030");
  assert.equal(row.discDate, "2026-05-13");
  assert.equal(row.netSales, 1000000);
  assert.equal(row.operatingProfit, 50000);
  assert.equal(row.profit, 30000);
});
await test("normalizeFinancialRow: フォールバック用のV1形式キー名でも正規化できる", () => {
  // 実際のV2 APIでは使われないが、候補に残してあるV1形式のキー名でも動くことの確認
  const row = normalizeFinancialRow({
    LocalCode: "86970",
    Code: "8697",
    DisclosedDate: "2023-04-27",
    DisclosedTime: "12:00:00",
    NetSales: "133991000000",
    OperatingProfit: "68253000000",
    OrdinaryProfit: "", // IFRS採用企業は空文字列になりうる
    Profit: "46342000000",
    EarningsPerShare: "88.03",
    BookValuePerShare: "599.47",
    EquityToAssetRatio: "0.004",
  });
  assert.equal(row.discDate, "2023-04-27");
  assert.equal(row.netSales, 133991000000);
  assert.equal(row.operatingProfit, 68253000000);
  assert.equal(row.ordinaryProfit, null); // 空文字列は0ではなくnullになるべき
  assert.equal(row.profit, 46342000000);
  assert.equal(row.eps, 88.03);
  assert.equal(row.bps, 599.47);
  assert.equal(row.equityToAssetRatio, 0.004);
});
await test("normalizeFinancialRow: 実際のJ-Quants V2レスポンス形式(短縮キー名)を正規化する", () => {
  // 2026-09、信越化学工業(4063)の実データで確認した本物のレスポンス形式
  const row = normalizeFinancialRow({
    DiscDate: "2024-07-26",
    DiscTime: "15:00:00",
    Code: "40630",
    DocType: "1QFinancialStatements_Consolidated_JP",
    Sales: "597930000000",
    OP: "191023000000",
    OdP: "219810000000",
    NP: "144021000000",
    EPS: "72.21",
    BPS: "2234.22",
    EqAR: "0.836",
  });
  assert.equal(row.code, "40630");
  assert.equal(row.discDate, "2024-07-26");
  assert.equal(row.netSales, 597930000000);
  assert.equal(row.operatingProfit, 191023000000); // OPキーが正しく拾えているかの検証（今回の修正の核心）
  assert.equal(row.ordinaryProfit, 219810000000); // OdPキー
  assert.equal(row.profit, 144021000000); // NPキー
  assert.equal(row.eps, 72.21);
  assert.equal(row.bps, 2234.22);
  assert.equal(row.equityToAssetRatio, 0.836); // EqARキー
});
await test("normalizeFinancialRow: 実データ形式で空文字列項目(配当等)はnullとして無視される", () => {
  const row = normalizeFinancialRow({
    DiscDate: "2024-07-26",
    Code: "40630",
    Sales: "597930000000",
    OP: "191023000000",
    OdP: "219810000000",
    NP: "144021000000",
    EPS: "72.21",
    BPS: "2234.22",
    EqAR: "0.836",
    Div1Q: "", // 未使用フィールド。正規化対象外だが、影響が無いことを確認
  });
  assert.equal(row.operatingProfit, 191023000000);
  assert.ok(!Number.isNaN(row.operatingProfit));
});
await test("normalizeFinancialRow: discDateが無ければnull", () => {
  assert.equal(normalizeFinancialRow({ Code: "72030" }), null);
});
await test("selectLatestAvailableFinancials: cutoffDate以降(同日含む)の開示は除外する", () => {
  const rows = [
    normalizeFinancialRow({ Code: "1", DiscDate: "2026-05-01", NetSales: "100" }),
    normalizeFinancialRow({ Code: "1", DiscDate: "2026-06-01", NetSales: "200" }), // cutoffDate当日 → 除外
    normalizeFinancialRow({ Code: "1", DiscDate: "2026-06-02", NetSales: "300" }), // cutoffDateより後 → 除外
  ];
  const latest = selectLatestAvailableFinancials(rows, "2026-06-01");
  assert.equal(latest.netSales, 100);
});
await test("selectLatestAvailableFinancials: 利用可能な開示が無ければnull", () => {
  const rows = [normalizeFinancialRow({ Code: "1", DiscDate: "2026-07-01", NetSales: "100" })];
  assert.equal(selectLatestAvailableFinancials(rows, "2026-06-01"), null);
});
await test("buildAvailableFinancialsByCode: 銘柄コードごとに最新の利用可能開示を選ぶ", () => {
  const rawByCode = new Map([
    ["1", [
      { Code: "1", DiscDate: "2026-03-01", NetSales: "100" },
      { Code: "1", DiscDate: "2026-06-01", NetSales: "200" }, // cutoff当日なので除外されるはず
    ]],
  ]);
  const result = buildAvailableFinancialsByCode(rawByCode, "2026-06-01");
  assert.equal(result.get("1").netSales, 100);
});

console.log("[test] screening.js (computeScreeningScore)");
await test("computeScreeningScore: モメンタム・相対強度・RSIを合成する", () => {
  const feature = {
    priceChange5d: 5,
    priceChange20d: 10,
    relativeStrength20d: 3,
    rsi14: 70,
    volumeChange20d: 20,
  };
  const w = config.SCREENING.scoreWeights;
  const expected =
    w.momentum5d * 5 + w.momentum20d * 10 + w.relativeStrength * 3 + w.rsiExtremity * 20 + w.volumeChange * 20;
  assert.ok(Math.abs(computeScreeningScore(feature) - expected) < 1e-9);
});

console.log("[test] screening.js");
await test("screenToPool: 閾値未満は除外される", () => {
  const features = [
    { code: "A", priceChange5d: 0.1, volumeChange20d: 0 },
    { code: "B", priceChange5d: 5, volumeChange20d: 0 },
  ];
  const pool = screenToPool(features);
  assert.deepEqual(pool.map((f) => f.code), ["B"]);
});
await test("screenToPool: 株価がminPrice未満の銘柄(超低位株)は除外される", () => {
  const features = [
    { code: "LOW", priceChange5d: 10, volumeChange20d: 0, price: 50 }, // minPrice(100)未満
    { code: "OK", priceChange5d: 10, volumeChange20d: 0, price: 500 },
  ];
  const pool = screenToPool(features);
  assert.deepEqual(pool.map((f) => f.code), ["OK"]);
});
await test("screenToPool: 20日平均売買代金がminAvgTradingValueYen未満の銘柄(流動性不足)は除外される", () => {
  const features = [
    // price×volumeSma20 = 500×1000 = 50万円 → 閾値(5,000万円)未満で除外
    { code: "ILLIQUID", priceChange5d: 10, volumeChange20d: 0, price: 500, volumeSma20: 1000 },
    // price×volumeSma20 = 1000×100000 = 1億円 → 閾値以上で通過
    { code: "LIQUID", priceChange5d: 10, volumeChange20d: 0, price: 1000, volumeSma20: 100000 },
  ];
  const pool = screenToPool(features);
  assert.deepEqual(pool.map((f) => f.code), ["LIQUID"]);
});
await test("screenToPool: price/volumeSma20が無い(未計算の)特徴量は流動性フィルタでは除外しない", () => {
  // 既存のシンプルな特徴量オブジェクト（price/volumeSma20を持たない）との後方互換性を確認
  const features = [{ code: "A", priceChange5d: 5, volumeChange20d: 0 }];
  const pool = screenToPool(features);
  assert.deepEqual(pool.map((f) => f.code), ["A"]);
});
await test("selectGeminiCandidates: config.GEMINI.candidateCount件に絞る", () => {
  const pool = Array.from({ length: 50 }, (_, i) => ({ code: `C${i}`, priceChange5d: 10 - i }));
  const originalCandidateCount = config.GEMINI.candidateCount;
  config.GEMINI.candidateCount = 10; // テスト用に件数を固定する(既定は150)
  let selected;
  try {
    selected = selectGeminiCandidates(pool);
  } finally {
    config.GEMINI.candidateCount = originalCandidateCount;
  }
  assert.equal(selected.length, 10); // config.GEMINI.candidateCount のデフォルト値
});
await test("screenToPool: 4,400銘柄規模のデータでもエラーなく高速に動作する（全銘柄化の検証）", () => {
  const features = Array.from({ length: 4400 }, (_, i) => ({
    code: String(1000 + i),
    priceChange5d: (i % 41) - 20, // -20〜+20の範囲でばらけさせる
    priceChange20d: (i % 61) - 30,
    volumeChange20d: (i % 101) - 50,
    rsi14: i % 100,
    price: 100 + (i % 5000),
    volumeSma20: 1000 + (i % 500000),
    relativeStrength20d: null,
  }));
  const start = Date.now();
  const pool = screenToPool(features);
  const elapsedMs = Date.now() - start;

  assert.ok(pool.length <= config.SCREENING.poolSize, "poolSizeを超えてはいけない");
  assert.ok(elapsedMs < 2000, `4,400件の処理に${elapsedMs}msかかっており遅すぎる`);
  // スコア降順にソートされていることを確認
  for (let i = 1; i < pool.length; i++) {
    assert.ok(computeScreeningScore(pool[i - 1]) >= computeScreeningScore(pool[i]));
  }
});

console.log("[test] backtest.js");
await test("evaluatePrediction: 30営業日分ない場合はnull", () => {
  const prediction = { code: "A", cutoffDate: "2026-06-01", price: 1000 };
  const future = [{ date: "2026-06-02", close: 1010 }];
  assert.equal(evaluatePrediction(prediction, future), null);
});
await test("evaluatePrediction: +5%以上でhit=true", () => {
  const prediction = { code: "A", cutoffDate: "2026-06-01", price: 1000 };
  const future = [];
  for (let i = 1; i <= 30; i++) {
    future.push({ date: `2026-07-${String(i).padStart(2, "0")}`, close: i === 30 ? 1060 : 1000 });
  }
  const result = evaluatePrediction(prediction, future);
  assert.equal(result.hit, true);
  assert.ok(Math.abs(result.futureReturn30d - 6) < 1e-9);
});
await test("evaluatePrediction: +5%未満でhit=false", () => {
  const prediction = { code: "A", cutoffDate: "2026-06-01", price: 1000 };
  const future = [];
  for (let i = 1; i <= 30; i++) {
    future.push({ date: `2026-07-${String(i).padStart(2, "0")}`, close: i === 30 ? 1020 : 1000 });
  }
  const result = evaluatePrediction(prediction, future);
  assert.equal(result.hit, false);
});
await test("summarizeHitRateByScoreBand: スコア帯ごとの的中率を集計する", () => {
  const data = [
    { score: 85, hit: true },
    { score: 82, hit: false },
    { score: 65, hit: true },
  ];
  const summary = summarizeHitRateByScoreBand(data, [
    [80, 100],
    [60, 79],
  ]);
  assert.equal(summary[0].count, 2);
  assert.equal(summary[0].hitRate, 50);
  assert.equal(summary[1].count, 1);
  assert.equal(summary[1].hitRate, 100);
});

console.log("[test] analysis.js");
await test("pearsonCorrelation: 完全な正の相関で1になる", () => {
  const xs = [1, 2, 3, 4, 5];
  const ys = [2, 4, 6, 8, 10];
  assert.ok(Math.abs(pearsonCorrelation(xs, ys) - 1) < 1e-9);
});
await test("pearsonCorrelation: 完全な負の相関で-1になる", () => {
  const xs = [1, 2, 3, 4, 5];
  const ys = [10, 8, 6, 4, 2];
  assert.ok(Math.abs(pearsonCorrelation(xs, ys) - -1) < 1e-9);
});
await test("pearsonCorrelation: 無関係な場合は0に近い", () => {
  const xs = [1, 2, 3, 4, 5, 6];
  const ys = [3, 1, 4, 1, 5, 9]; // ランダムに近い並び
  const r = pearsonCorrelation(xs, ys);
  assert.ok(r !== null && Math.abs(r) < 1);
});
await test("pearsonCorrelation: サンプル数不足はnull", () => {
  assert.equal(pearsonCorrelation([1, 2], [1, 2]), null);
});
await test("computeQuantileBands: 指定した数のバンドに分割する", () => {
  const scores = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const bands = computeQuantileBands(scores, 2);
  assert.equal(bands.length, 2);
  assert.ok(bands[0][0] <= bands[0][1]);
  assert.ok(bands[1][0] <= bands[1][1]);
});
await test("summarizeByBand: バンドごとにhit率・平均/中央値リターンを集計する", () => {
  const samples = [
    { score: 10, futureReturn30d: 10, hit: true },
    { score: 12, futureReturn30d: -5, hit: false },
    { score: 1, futureReturn30d: 2, hit: false },
  ];
  const bands = [
    [10, 20],
    [0, 9],
  ];
  const summary = summarizeByBand(samples, bands);
  assert.equal(summary[0].count, 2);
  assert.equal(summary[0].hitRatePct, 50);
  assert.equal(summary[0].avgReturnPct, 2.5);
  assert.equal(summary[1].count, 1);
  assert.equal(summary[1].avgReturnPct, 2);
});
await test("topNByDate: 日付ごとにスコア上位N件の平均リターンを計算する", () => {
  const samples = [
    { code: "A", cutoffDate: "2026-01-01", score: 10, futureReturn30d: 5 },
    { code: "B", cutoffDate: "2026-01-01", score: 5, futureReturn30d: -5 },
    { code: "C", cutoffDate: "2026-01-01", score: 20, futureReturn30d: 15 },
  ];
  const result = topNByDate(samples, [1, 2]);
  assert.deepEqual(result["2026-01-01"].top1.codes, ["C"]);
  assert.equal(result["2026-01-01"].top1.avgReturnPct, 15);
  assert.equal(result["2026-01-01"].top2.avgReturnPct, 10); // (15+5)/2
});

console.log("[test] gemini.js (Phase2: 短期売買向けフィールドの正規化)");
await test("normalizeRating: 明示的なratingをそのまま使う", async () => {
  const { normalizeRating } = await import("../src/gemini.js");
  assert.equal(normalizeRating({ rating: "BUY" }), "BUY");
  assert.equal(normalizeRating({ rating: "sell" }), "SELL");
});
await test("normalizeRating: ratingが無ければstanceから変換する（後方互換）", async () => {
  const { normalizeRating } = await import("../src/gemini.js");
  assert.equal(normalizeRating({ stance: "positive" }), "BUY");
  assert.equal(normalizeRating({ stance: "negative" }), "SELL");
  assert.equal(normalizeRating({ stance: "neutral" }), "HOLD");
});
await test("normalizeRating: 想定外の値は安全側のHOLDにする", async () => {
  const { normalizeRating } = await import("../src/gemini.js");
  assert.equal(normalizeRating({ rating: "STRONG_BUY" }), "HOLD");
  assert.equal(normalizeRating({}), "HOLD");
});
await test("normalizeRisk: 明示的なriskをそのまま使う", async () => {
  const { normalizeRisk } = await import("../src/gemini.js");
  assert.equal(normalizeRisk({ risk: "HIGH" }), "HIGH");
  assert.equal(normalizeRisk({ risk: "low" }), "LOW");
});
await test("normalizeRisk: riskが無ければdownsideRiskから3段階に変換する", async () => {
  const { normalizeRisk } = await import("../src/gemini.js");
  assert.equal(normalizeRisk({ downsideRisk: 70 }), "HIGH");
  assert.equal(normalizeRisk({ downsideRisk: 40 }), "MEDIUM");
  assert.equal(normalizeRisk({ downsideRisk: 20 }), "LOW");
  assert.equal(normalizeRisk({}), "MEDIUM");
});

console.log("[test] pipelineD1.js (D1保存の統合ロジック)");
await test("saveToD1: CF_D1_DATABASE_ID未設定ならスキップし、パイプラインを止めない", async () => {
  const original = process.env.CF_D1_DATABASE_ID;
  delete process.env.CF_D1_DATABASE_ID;
  try {
    const { saveToD1 } = await import("../src/pipelineD1.js");
    const result = await saveToD1(
      { predictionExecutedAt: "2026-09-14T06:00:00Z", cutoffDate: "2026-09-13" },
      { stocks: [], pricesByCode: new Map(), financialsByCode: new Map() }
    );
    assert.equal(result.enabled, false);
  } finally {
    if (original) process.env.CF_D1_DATABASE_ID = original;
  }
});
await test("saveToD1: stock_pricesがMapのまま正しく保存される(Map二重変換バグの回帰確認)", async () => {
  process.env.CF_ACCOUNT_ID = "acc";
  process.env.CF_D1_DATABASE_ID = "db";
  process.env.CF_API_TOKEN = "tok";
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    return new Response(
      JSON.stringify({ success: true, result: [{ results: [], meta: { last_row_id: 7 } }] }),
      { status: 200 }
    );
  };
  try {
    const { saveToD1 } = await import("../src/pipelineD1.js");
    const result = await saveToD1(
      { predictionExecutedAt: "2026-09-14T06:00:00Z", cutoffDate: "2026-09-13" },
      {
        stocks: [{ code: "7203" }],
        pricesByCode: new Map([["7203", [{ date: "2026-09-13", close: 2800, volume: 100 }]]]),
        financialsByCode: new Map(),
      }
    );
    assert.equal(result.enabled, true);
    // 【回帰テスト】以前、pricesByCodeをMapで渡しているのにsaveToD1内部で
    // 再度Object.entries()変換していたため、常に0件保存になるバグがあった。
    // 実際に1件書き込まれることを明示的に検証する。
    assert.equal(result.stockPrices, 1, "stock_pricesが書き込まれていない(Map二重変換バグの回帰確認)");
  } finally {
    global.fetch = originalFetch;
  }
});
await test("saveToD1: 一部テーブルの保存が失敗しても他は継続する", async () => {
  process.env.CF_ACCOUNT_ID = "acc";
  process.env.CF_D1_DATABASE_ID = "db";
  process.env.CF_API_TOKEN = "tok";
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    // stock_pricesの保存だけ失敗させる
    if (body.sql.includes("stock_prices")) {
      return new Response("boom", { status: 500 });
    }
    return new Response(
      JSON.stringify({ success: true, result: [{ results: [], meta: { last_row_id: 1 } }] }),
      { status: 200 }
    );
  };
  try {
    const { saveToD1 } = await import("../src/pipelineD1.js");
    const result = await saveToD1(
      { predictionExecutedAt: "2026-09-14T06:00:00Z", cutoffDate: "2026-09-13" },
      {
        stocks: [{ code: "7203" }],
        pricesByCode: new Map([["7203", [{ date: "2026-09-13", close: 2800 }]]]),
        financialsByCode: new Map(),
      }
    );
    // stock_pricesは失敗するが、stocksは成功している
    assert.equal(result.stocks, 1);
    assert.ok(result.failures.some((f) => f.stage === "stock_prices"));
  } finally {
    global.fetch = originalFetch;
  }
});
await test("saveToD1: stocksにname/marketが含まれる場合はそのままstocksテーブルへ渡す（銘柄マスタ対応）", async () => {
  process.env.CF_ACCOUNT_ID = "acc";
  process.env.CF_D1_DATABASE_ID = "db";
  process.env.CF_API_TOKEN = "tok";
  const originalFetch = global.fetch;
  const capturedBodies = [];
  global.fetch = async (url, opts) => {
    capturedBodies.push(JSON.parse(opts.body));
    return new Response(
      JSON.stringify({ success: true, result: [{ results: [], meta: { last_row_id: 1 } }] }),
      { status: 200 }
    );
  };
  try {
    const { saveToD1 } = await import("../src/pipelineD1.js");
    await saveToD1(
      { predictionExecutedAt: "2026-09-14T06:00:00Z", cutoffDate: "2026-09-13" },
      {
        stocks: [{ code: "7203", name: "トヨタ自動車", market: "プライム" }],
        pricesByCode: new Map(),
        financialsByCode: new Map(),
      }
    );
    const stocksInsert = capturedBodies.find((b) => b.sql.includes("INSERT OR REPLACE INTO stocks"));
    assert.ok(stocksInsert, "stocksへのINSERTが実行されていない");
    assert.deepEqual(stocksInsert.params, ["7203", "トヨタ自動車", "プライム", stocksInsert.params[3]]);
    // saveToD1はai_evaluationsをもう保存しない(saveEvaluationIncrementalへ移動済み)
    const aiInsert = capturedBodies.find((b) => b.sql.includes("INSERT INTO ai_evaluations"));
    assert.equal(aiInsert, undefined);
  } finally {
    global.fetch = originalFetch;
  }
});
await test("saveEvaluationIncremental: AI評価1件をその場で即時保存し、3つの日付を正しく設定する", async () => {
  process.env.CF_ACCOUNT_ID = "acc";
  process.env.CF_D1_DATABASE_ID = "db";
  process.env.CF_API_TOKEN = "tok";
  const originalFetch = global.fetch;
  const capturedBodies = [];
  global.fetch = async (url, opts) => {
    capturedBodies.push(JSON.parse(opts.body));
    return new Response(
      JSON.stringify({ success: true, result: [{ results: [], meta: { last_row_id: 7 } }] }),
      { status: 200 }
    );
  };
  try {
    const { saveEvaluationIncremental } = await import("../src/pipelineD1.js");
    const { D1Client } = await import("../src/d1.js");
    const d1 = new D1Client({ accountId: "acc", databaseId: "db", apiToken: "tok" });
    const id = await saveEvaluationIncremental(
      d1,
      { predictionExecutedAt: "2026-09-14T06:00:00Z", cutoffDate: "2026-09-13" },
      { code: "7203", dataAsOf: "2026-09-13", score: 82, rating: "BUY", price: 2800, positiveFactors: [], negativeFactors: [] },
      new Set()
    );
    assert.equal(id, 7);
    const aiInsert = capturedBodies.find((b) => b.sql.includes("INSERT INTO ai_evaluations"));
    assert.ok(aiInsert, "ai_evaluationsへのINSERTが実行されていない");
    assert.equal(aiInsert.params[1], "2026-09-14"); // evaluation_date(実行日)
    assert.equal(aiInsert.params[2], "2026-09-13"); // data_as_of_date(市場データ基準日)
    assert.equal(aiInsert.params[3], "2026-09-14T06:00:00Z"); // generated_at
    // INSERT方式（UPDATEやINSERT OR REPLACEではない）であることを確認
    assert.ok(!aiInsert.sql.includes("REPLACE"));
    assert.ok(!aiInsert.sql.includes("UPDATE"));
  } finally {
    global.fetch = originalFetch;
  }
});

console.log("[test] d1Repository.js");
await test("saveStockPricesToD1: Mapを行配列に変換してbatchInsertする", async () => {
  const { saveStockPricesToD1 } = await import("../src/d1Repository.js");
  let capturedTable, capturedColumns, capturedRows;
  const fakeD1 = {
    async batchInsertOrReplace(table, columns, rows) {
      capturedTable = table;
      capturedColumns = columns;
      capturedRows = rows;
      return rows.length;
    },
  };
  const pricesByCode = new Map([
    ["7203", [{ date: "2026-06-01", close: 2800, high: 2850, low: 2780, volume: 1000 }]],
  ]);
  const written = await saveStockPricesToD1(fakeD1, pricesByCode);
  assert.equal(written, 1);
  assert.equal(capturedTable, "stock_prices");
  assert.ok(capturedColumns.includes("close"));
  assert.equal(capturedRows[0][0], "7203");
  assert.equal(capturedRows[0][5], 2800); // close
});
await test("saveAiEvaluationToD1: risk・expected_holding_daysを含む全フィールドを分けて保存し、idを返す", async () => {
  // 【Phase2追加】0002マイグレーションでai_evaluationsにrisk/expected_holding_daysカラムを
  // 追加したことに伴い、列の並び順が変わっている（risk/expected_holding_daysが挿入された分、
  // 後続の列のインデックスが後ろにずれる）。この並びがSQL文と実際にズレていないことを確認する。
  const { saveAiEvaluationToD1 } = await import("../src/d1Repository.js");
  let capturedParams, capturedSql;
  const fakeD1 = {
    async run(sql, params) {
      capturedSql = sql;
      capturedParams = params;
      assert.ok(sql.includes("INSERT INTO ai_evaluations"));
      return { results: [], meta: { last_row_id: 42 } };
    },
  };
  const id = await saveAiEvaluationToD1(fakeD1, {
    code: "7203",
    evaluationDate: "2026-09-14",
    dataAsOfDate: "2026-09-13",
    generatedAt: "2026-09-14T06:00:00Z",
    score: 82,
    rating: "BUY",
    risk: "MEDIUM",
    upsideProbability: 60,
    downsideRisk: 40,
    expectedReturn: 3.5,
    expectedHoldingDays: 5,
    confidence: 70,
    positiveFactors: ["a"],
    negativeFactors: [],
    usedFeatures: { x: 1 },
  });
  assert.equal(id, 42);
  assert.ok(capturedSql.includes("risk"));
  assert.ok(capturedSql.includes("expected_holding_days"));
  assert.equal(capturedParams[1], "2026-09-14"); // evaluation_date
  assert.equal(capturedParams[2], "2026-09-13"); // data_as_of_date
  assert.equal(capturedParams[3], "2026-09-14T06:00:00Z"); // generated_at
  assert.equal(capturedParams[6], "MEDIUM"); // risk
  assert.equal(capturedParams[10], 5); // expected_holding_days
  assert.equal(capturedParams[14], '["a"]'); // positive_factors(JSON文字列。risk/expected_holding_days追加でインデックスが12→14にずれた)
});
await test("saveAiEvaluationsToD1: 1件失敗しても残りは継続する", async () => {
  const { saveAiEvaluationsToD1 } = await import("../src/d1Repository.js");
  let callCount = 0;
  const fakeD1 = {
    async run() {
      callCount++;
      if (callCount === 2) throw new Error("D1 temporary failure");
      return { results: [], meta: { last_row_id: callCount } };
    },
  };
  const result = await saveAiEvaluationsToD1(fakeD1, [
    { code: "A", evaluationDate: "d", dataAsOfDate: "d", generatedAt: "t" },
    { code: "B", evaluationDate: "d", dataAsOfDate: "d", generatedAt: "t" },
    { code: "C", evaluationDate: "d", dataAsOfDate: "d", generatedAt: "t" },
  ]);
  assert.equal(result.savedIds.length, 2);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].code, "B");
});

console.log("[test] d1.js");
await test("D1Client.query: 成功時にresults配列を返す", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    assert.ok(url.includes("/d1/database/"));
    const body = JSON.parse(opts.body);
    assert.equal(body.sql, "SELECT * FROM stocks WHERE code = ?");
    assert.deepEqual(body.params, ["7203"]);
    return new Response(
      JSON.stringify({ success: true, result: [{ results: [{ code: "7203", name: "Toyota" }] }] }),
      { status: 200 }
    );
  };
  try {
    const { D1Client } = await import("../src/d1.js");
    const db = new D1Client({ accountId: "a", databaseId: "b", apiToken: "c" });
    const rows = await db.query("SELECT * FROM stocks WHERE code = ?", ["7203"]);
    assert.deepEqual(rows, [{ code: "7203", name: "Toyota" }]);
  } finally {
    global.fetch = originalFetch;
  }
});
await test("D1Client.query: success:falseはエラーを投げる", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response(JSON.stringify({ success: false, errors: [{ message: "syntax error" }] }), {
      status: 200,
    });
  try {
    const { D1Client } = await import("../src/d1.js");
    const db = new D1Client({ accountId: "a", databaseId: "b", apiToken: "c" });
    await assert.rejects(() => db.query("BAD SQL"));
  } finally {
    global.fetch = originalFetch;
  }
});
await test("D1Client: 必須パラメータ不足はコンストラクタでエラー", async () => {
  const { D1Client } = await import("../src/d1.js");
  assert.throws(() => new D1Client({ accountId: "a" }));
});
await test("batchInsertOrReplace: 複数行を1つのSQLにまとめる", async () => {
  const originalFetch = global.fetch;
  const capturedBodies = [];
  global.fetch = async (url, opts) => {
    capturedBodies.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), { status: 200 });
  };
  try {
    const { D1Client } = await import("../src/d1.js");
    const db = new D1Client({ accountId: "a", databaseId: "b", apiToken: "c" });
    const written = await db.batchInsertOrReplace(
      "stocks",
      ["code", "name"],
      [["7203", "Toyota"], ["6758", "Sony"]]
    );
    assert.equal(written, 2);
    assert.equal(capturedBodies.length, 1); // 2行が1リクエストにまとまる
    assert.ok(capturedBodies[0].sql.includes("INSERT OR REPLACE INTO stocks"));
    assert.deepEqual(capturedBodies[0].params, ["7203", "Toyota", "6758", "Sony"]);
  } finally {
    global.fetch = originalFetch;
  }
});
await test("batchInsertOrReplace: chunkSizeを超えると複数リクエストに分割される", async () => {
  const originalFetch = global.fetch;
  let callCount = 0;
  global.fetch = async () => {
    callCount++;
    return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), { status: 200 });
  };
  try {
    const { D1Client } = await import("../src/d1.js");
    const db = new D1Client({ accountId: "a", databaseId: "b", apiToken: "c" });
    const rows = Array.from({ length: 5 }, (_, i) => [String(i), "x"]);
    const written = await db.batchInsertOrReplace("stocks", ["code", "name"], rows, 2);
    assert.equal(written, 5);
    assert.equal(callCount, 3); // 2+2+1
  } finally {
    global.fetch = originalFetch;
  }
});
await test("batchInsertOrReplace: 空配列なら何もせず0を返す", async () => {
  const { D1Client } = await import("../src/d1.js");
  const db = new D1Client({ accountId: "a", databaseId: "b", apiToken: "c" });
  assert.equal(await db.batchInsertOrReplace("stocks", ["code"], []), 0);
});
await test("batchInsertOrReplace: D1の上限(100バインド変数)を超えないよう列数から自動計算する", async () => {
  // 実データ検証で発覚: 11列のテーブルでchunkSize未指定(200行)にすると
  // 200*11=2200個のバインド変数になり、D1の上限100を大幅に超えて
  // "too many SQL variables"エラーになっていた。列数から安全な行数を自動計算することを保証する。
  const originalFetch = global.fetch;
  const capturedParamCounts = [];
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    capturedParamCounts.push(body.params.length);
    return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), { status: 200 });
  };
  try {
    const { D1Client } = await import("../src/d1.js");
    const db = new D1Client({ accountId: "a", databaseId: "b", apiToken: "c" });
    const columns = Array.from({ length: 11 }, (_, i) => `col${i}`); // financialsを想定した11列
    const rows = Array.from({ length: 250 }, () => columns.map(() => "v"));
    const written = await db.batchInsertOrReplace("financials", columns, rows); // chunkSize省略
    assert.equal(written, 250);
    for (const count of capturedParamCounts) {
      assert.ok(count <= 100, `バインド変数が上限100を超えている: ${count}`);
    }
  } finally {
    global.fetch = originalFetch;
  }
});
await test("batchInsertOrReplace: 呼び出し側指定のchunkSizeがD1上限を超える場合は上限側を優先する", async () => {
  const originalFetch = global.fetch;
  const capturedParamCounts = [];
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    capturedParamCounts.push(body.params.length);
    return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), { status: 200 });
  };
  try {
    const { D1Client } = await import("../src/d1.js");
    const db = new D1Client({ accountId: "a", databaseId: "b", apiToken: "c" });
    const columns = ["a", "b", "c", "d", "e", "f", "g", "h", "i"]; // stock_pricesを想定した9列
    const rows = Array.from({ length: 50 }, () => columns.map(() => "v"));
    // 呼び出し側が誤って200を指定しても、9列×200=1800は上限を超えるため自動的に抑制される
    await db.batchInsertOrReplace("stock_prices", columns, rows, 200);
    for (const count of capturedParamCounts) {
      assert.ok(count <= 100, `バインド変数が上限100を超えている: ${count}`);
    }
  } finally {
    global.fetch = originalFetch;
  }
});

console.log("[test] marketDataService.js");
await test("discoverSubscriptionBoundary: 今日(JST)の全銘柄分のデータが取得できれば遅延なしと判定する", async () => {
  const originalFetch = global.fetch;
  const originalMinRows = config.LATEST_DATE.minRowsForCompleteDay;
  config.LATEST_DATE.minRowsForCompleteDay = 1; // テストなので、1件あれば「全銘柄分が揃っている」とみなす
  global.fetch = async () =>
    new Response(JSON.stringify({ data: [{ Date: "2026-01-01", Code: "13010" }] }), { status: 200 });
  try {
    const { discoverSubscriptionBoundary, resetSubscriptionBoundaryCache } = await import(
      "../src/marketDataService.js"
    );
    resetSubscriptionBoundaryCache();
    const boundary = await discoverSubscriptionBoundary(new JQuantsClient("dummy"));
    assert.equal(boundary.discoveredVia, "direct-success");
    assert.equal(boundary.to, jstDateString());
  } finally {
    global.fetch = originalFetch;
    config.LATEST_DATE.minRowsForCompleteDay = originalMinRows;
  }
});
await test("discoverSubscriptionBoundary: 今日のデータがまだ無い(0件)ときは、データがある最新の取引日を使う(今日を最新日にしない)", async () => {
  const originalFetch = global.fetch;
  const originalMinRows = config.LATEST_DATE.minRowsForCompleteDay;
  config.LATEST_DATE.minRowsForCompleteDay = 1;
  const todayCompact = jstDateString().replaceAll("-", "");
  global.fetch = async (url) => {
    const isToday = String(url).includes(`date=${todayCompact}`);
    return new Response(JSON.stringify({ data: isToday ? [] : [{ Date: "2026-01-01", Code: "13010" }] }), {
      status: 200,
    });
  };
  try {
    const { discoverSubscriptionBoundary, resetSubscriptionBoundaryCache } = await import(
      "../src/marketDataService.js"
    );
    resetSubscriptionBoundaryCache();
    const boundary = await discoverSubscriptionBoundary(new JQuantsClient("dummy", { intervalMs: 0 }));
    assert.equal(boundary.discoveredVia, "latest-with-data");
    assert.ok(boundary.to < jstDateString(), `今日(${jstDateString()})はデータが無いので、それより前の日付になるはず: ${boundary.to}`);
    const weekday = new Date(boundary.to + "T00:00:00Z").getUTCDay();
    assert.ok(weekday !== 0 && weekday !== 6, "土日は取引日ではない");
  } finally {
    global.fetch = originalFetch;
    config.LATEST_DATE.minRowsForCompleteDay = originalMinRows;
  }
});
await test("discoverSubscriptionBoundary: 400エラーメッセージから提供期間を検出する（Freeプラン等）", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        message:
          "Your subscription covers the following dates: 2024-06-20 ~ 2026-06-20. If you want more data, please check other plans",
      }),
      { status: 400 }
    );
  try {
    const { discoverSubscriptionBoundary, resetSubscriptionBoundaryCache } = await import(
      "../src/marketDataService.js"
    );
    resetSubscriptionBoundaryCache();
    const boundary = await discoverSubscriptionBoundary(new JQuantsClient("dummy"));
    assert.equal(boundary.discoveredVia, "error-message");
    assert.equal(boundary.to, "2026-06-20");
    assert.equal(boundary.from, "2024-06-20");
  } finally {
    global.fetch = originalFetch;
  }
});
await test("discoverSubscriptionBoundary: 解析できないエラーはconfigの値にフォールバックする", async () => {
  const originalFetch = global.fetch;
  const originalDelay = config.JQUANTS_DELAY_DAYS;
  const originalRetry = { ...config.JQUANTS_RETRY };
  config.JQUANTS_DELAY_DAYS = 90; // 検出失敗時の「最後の保険」(通常は0)を明示的に設定する
  config.JQUANTS_RETRY.maxRetriesOnTransient = 0; // テストなので、5xxの再試行(待機)はしない
  global.fetch = async () => new Response("unexpected error", { status: 500 });
  try {
    const { discoverSubscriptionBoundary, resetSubscriptionBoundaryCache } = await import(
      "../src/marketDataService.js"
    );
    resetSubscriptionBoundaryCache();
    const boundary = await discoverSubscriptionBoundary(new JQuantsClient("dummy"));
    assert.equal(boundary.discoveredVia, "fallback-config");
    assert.ok(boundary.to < jstDateString());
  } finally {
    global.fetch = originalFetch;
    config.JQUANTS_DELAY_DAYS = originalDelay;
    Object.assign(config.JQUANTS_RETRY, originalRetry);
  }
});
await test("discoverSubscriptionBoundary: 同一実行内ではキャッシュされ再度probeしない", async () => {
  const originalFetch = global.fetch;
  const originalMinRows = config.LATEST_DATE.minRowsForCompleteDay;
  config.LATEST_DATE.minRowsForCompleteDay = 1;
  let callCount = 0;
  global.fetch = async () => {
    callCount++;
    return new Response(JSON.stringify({ data: [{ Date: "2026-01-01", Code: "13010" }] }), { status: 200 });
  };
  try {
    const { discoverSubscriptionBoundary, resetSubscriptionBoundaryCache } = await import(
      "../src/marketDataService.js"
    );
    resetSubscriptionBoundaryCache();
    await discoverSubscriptionBoundary(new JQuantsClient("dummy"));
    await discoverSubscriptionBoundary(new JQuantsClient("dummy"));
    assert.equal(callCount, 1);
  } finally {
    global.fetch = originalFetch;
    config.LATEST_DATE.minRowsForCompleteDay = originalMinRows;
  }
});
await test("resolveEffectiveCutoffDate: 手動指定があればそれを優先する", async () => {
  const { resolveEffectiveCutoffDate } = await import("../src/marketDataService.js");
  const result = await resolveEffectiveCutoffDate(new JQuantsClient("dummy"), "2026-01-01");
  assert.equal(result.cutoffDate, "2026-01-01");
  assert.equal(result.source, "manual");
});
await test("resolveEffectiveCutoffDate: 未指定なら自動検出した最新日を使う", async () => {
  const originalFetch = global.fetch;
  const originalMinRows = config.LATEST_DATE.minRowsForCompleteDay;
  config.LATEST_DATE.minRowsForCompleteDay = 1;
  global.fetch = async () =>
    new Response(JSON.stringify({ data: [{ Date: "2026-01-01", Code: "13010" }] }), { status: 200 });
  try {
    const { resolveEffectiveCutoffDate, resetSubscriptionBoundaryCache } = await import(
      "../src/marketDataService.js"
    );
    resetSubscriptionBoundaryCache();
    const result = await resolveEffectiveCutoffDate(new JQuantsClient("dummy"), undefined);
    assert.equal(result.source, "auto-detected");
    assert.equal(result.cutoffDate, jstDateString());
  } finally {
    global.fetch = originalFetch;
    config.LATEST_DATE.minRowsForCompleteDay = originalMinRows;
  }
});

console.log("[test] listedInfo.js (Phase2: 銘柄マスタ正規化)");
await test("normalizeListedInfoRow: 実際のJ-Quants V2レスポンス形式(CoName/MktNm)を正規化する", async () => {
  // 2026-09、13010(極洋)の実データで確認した本物のレスポンス形式
  const { normalizeListedInfoRow } = await import("../src/listedInfo.js");
  const row = normalizeListedInfoRow({
    Date: "2026-06-26",
    Code: "13010",
    CoName: "極洋",
    CoNameEn: "KYOKUYO CO.,LTD.",
    S17: "1",
    S17Nm: "食品",
    S33: "0050",
    S33Nm: "水産・農林業",
    ScaleCat: "TOPIX Small 1",
    Mkt: "0111",
    MktNm: "プライム",
    Mrgn: "2",
    MrgnNm: "貸借",
    ProdCat: "011",
  });
  assert.deepEqual(row, { code: "1301", name: "極洋", market: "プライム" });
});
await test("normalizeListedInfoRow: フォールバック候補のキー名でも正規化できる", async () => {
  const { normalizeListedInfoRow } = await import("../src/listedInfo.js");
  const row = normalizeListedInfoRow({
    Code: "72030",
    CompanyName: "トヨタ自動車",
    MarketCodeName: "プライム",
  });
  assert.deepEqual(row, { code: "7203", name: "トヨタ自動車", market: "プライム" });
});
await test("normalizeListedInfoRow: codeが取得できない行はnull", async () => {
  const { normalizeListedInfoRow } = await import("../src/listedInfo.js");
  assert.equal(normalizeListedInfoRow({ CompanyName: "不明" }), null);
});
await test("buildListedInfoByCode: 配列をcode単位のMapに変換する", async () => {
  const { buildListedInfoByCode } = await import("../src/listedInfo.js");
  const map = buildListedInfoByCode([
    { Code: "72030", CompanyName: "トヨタ自動車", MarketCodeName: "プライム" },
    { Code: "67580", CompanyName: "ソニーグループ", MarketCodeName: "プライム" },
  ]);
  assert.equal(map.size, 2);
  assert.equal(map.get("7203").name, "トヨタ自動車");
  assert.equal(map.get("6758").name, "ソニーグループ");
});
await test("buildListedInfoByCode: 空・未定義配列は空のMapを返す", async () => {
  const { buildListedInfoByCode } = await import("../src/listedInfo.js");
  assert.equal(buildListedInfoByCode([]).size, 0);
  assert.equal(buildListedInfoByCode(undefined).size, 0);
});

await test("normalizeListedInfoRow: 英字を含む新しい証券コード(例: 135A0)も、株価データ(normalizeRawRow)と同じ形式になる", async () => {
  const { normalizeListedInfoRow } = await import("../src/listedInfo.js");
  const master = normalizeListedInfoRow({ Code: "135A0", CoName: "テスト銘柄", MktNm: "グロース" });
  const price = normalizeRawRow({ Code: "135A0", Date: "20261005", AdjC: 100 });
  assert.equal(master.code, "135A");
  assert.equal(master.code, price.code); // 株価データと銘柄マスタを同じコードで結び付けられる
});
await test("buildListedInfoByCode: 英字コードの銘柄も株価データのコードで引ける(全銘柄モードの市場区分フィルタで漏れない)", async () => {
  const { buildListedInfoByCode } = await import("../src/listedInfo.js");
  const map = buildListedInfoByCode([
    { Code: "135A0", CoName: "テスト銘柄", MktNm: "グロース" },
    { Code: "72030", CoName: "トヨタ自動車", MktNm: "プライム" },
    { Code: "72035", CoName: "5桁目が0以外はそのまま", MktNm: "プライム" },
  ]);
  assert.equal(map.get("135A").name, "テスト銘柄");
  assert.equal(map.get("7203").market, "プライム");
  assert.ok(map.has("72035"));
});

console.log("[test] worker/src/index.js (/api/ranking)");

/**
 * env.DB用のフェイクD1バインディング。
 * prepare(sql).bind(...args).all()/.first()/.run() というCloudflare D1ネイティブAPIの
 * インターフェースだけを最小限に再現する。
 */
function makeFakeD1Binding({
  rankingRows = [],
  evaluationRow = null,
  priceRows = [],
  shouldThrow = false,
  shouldThrowAll = false,
  shouldThrowFirst = false,
} = {}) {
  return {
    prepare(sql) {
      const statement = {
        sql,
        args: [],
        bind(...args) {
          statement.args = args;
          return statement;
        },
        async all() {
          if (shouldThrow || shouldThrowAll) throw new Error("D1 query failed (test)");
          if (sql.includes("FROM stock_prices")) {
            return { results: priceRows };
          }
          if (sql.includes("FROM ai_evaluations")) {
            return { results: rankingRows };
          }
          return { results: [] };
        },
        async first() {
          if (shouldThrow || shouldThrowFirst) throw new Error("D1 query failed (test)");
          if (sql.includes("FROM ai_evaluations")) {
            return evaluationRow;
          }
          return null;
        },
        async run() {
          return { meta: { last_row_id: 1 } };
        },
      };
      return statement;
    },
  };
}

await test("/api/ranking: D1のai_evaluationsからscore降順のランキングを返す", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const fakeDb = makeFakeD1Binding({
    rankingRows: [
      {
        code: "7203",
        stock_name: "トヨタ自動車",
        score: 90,
        rating: "BUY",
        risk: "MEDIUM",
        expected_return: 3.2,
        expected_holding_days: 5,
        upside_probability: 65,
        downside_risk: 30,
        confidence: 70,
        reasoning: "reason",
        summary: "summary",
        positive_factors: '["good news"]',
        negative_factors: "[]",
        evaluation_date: "2026-09-20",
        data_as_of_date: "2026-09-19",
        generated_at: "2026-09-20T06:00:00Z",
        price_at_evaluation: 2800,
      },
    ],
  });
  const res = await worker.fetch(new Request("https://example.com/api/ranking"), { DB: fakeDb });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.length, 1);
  assert.equal(body[0].code, "7203");
  assert.equal(body[0].name, "トヨタ自動車");
  assert.equal(body[0].rating, "BUY");
  assert.equal(body[0].risk, "MEDIUM"); // risk(LOW/MEDIUM/HIGH)が正しく返る
  assert.equal(body[0].expectedHoldingDays, 5); // expectedHoldingDaysが正しく返る
  assert.deepEqual(body[0].positiveFactors, ["good news"]); // JSON文字列がパースされて配列で返る
});

await test("/api/ranking: SQLが「今日のランキング日の最新の実行」のpipeline評価だけをscore降順で選ぶ構造になっている", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  let capturedSql = null;
  const fakeDb = {
    prepare(sql) {
      capturedSql = sql;
      const statement = {
        bind: () => statement,
        all: async () => ({ results: [] }),
      };
      return statement;
    },
  };
  await worker.fetch(new Request("https://example.com/api/ranking"), { DB: fakeDb });
  assert.ok(capturedSql.includes("FROM ai_evaluations"));
  assert.ok(capturedSql.includes("MAX(generated_at)")); // 今日の最新の1回の実行(generated_at)だけに絞る
  assert.ok(capturedSql.includes("date(generated_at, '-8 hours')")); // 日本時間17:00で「今日」が切り替わる
  assert.ok(capturedSql.includes("ae.source = 'pipeline'"));
  assert.ok(!capturedSql.includes("MAX(id)")); // 前日以前・前回完走分へのフォールバックはしない
  assert.ok(capturedSql.includes("ORDER BY ae.score DESC"));
  assert.ok(capturedSql.includes("LEFT JOIN stocks"));
});

await test("/api/ranking: ランキング日とlimitがD1へのbind引数に反映される（上限100件でキャップ）", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  let capturedArgs = null;
  const fakeDb = {
    prepare(sql) {
      const statement = {
        bind: (...args) => {
          capturedArgs = args;
          return statement;
        },
        all: async () => ({ results: [] }),
      };
      return statement;
    },
  };
  // ランキング日 = 日本時間17:00で切り替わる日付(UTCに -8時間を加えた日付)。
  // ただし土曜・日曜にあたる間は、直前の金曜(日次の実行は平日だけのため)。
  let rankingDay = new Date(Date.now() + (9 - 17) * 60 * 60 * 1000).toISOString().slice(0, 10);
  const rankingDow = new Date(`${rankingDay}T00:00:00Z`).getUTCDay();
  if (rankingDow === 6 || rankingDow === 0) {
    rankingDay = new Date(Date.parse(`${rankingDay}T00:00:00Z`) - (rankingDow === 6 ? 1 : 2) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  await worker.fetch(new Request("https://example.com/api/ranking?limit=5"), { DB: fakeDb });
  assert.deepEqual(capturedArgs, [rankingDay, 5]);

  await worker.fetch(new Request("https://example.com/api/ranking?limit=999"), { DB: fakeDb });
  assert.deepEqual(capturedArgs, [rankingDay, 100]); // MAX_RANKING_LIMIT(100)でキャップされる

  await worker.fetch(new Request("https://example.com/api/ranking"), { DB: fakeDb });
  assert.deepEqual(capturedArgs, [rankingDay, 20]); // limit未指定時のデフォルト(DEFAULT_RANKING_LIMIT)
});

await test("/api/ranking: Gemini分析が存在しない銘柄(ai_evaluationsに行が無い)は自然に除外される", async () => {
  // ai_evaluationsに行が無い＝そもそもfakeDbのrankingRowsに含まれない、という状態で
  // 追加のフィルタなしに空配列が返ることを確認する（除外ロジックが不要であることの裏付け）。
  const worker = (await import("../worker/src/index.js")).default;
  const fakeDb = makeFakeD1Binding({ rankingRows: [] });
  const res = await worker.fetch(new Request("https://example.com/api/ranking"), { DB: fakeDb });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, []);
});

await test("/api/ranking: env.DBが未設定でもクラッシュせず空配列を返す", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const res = await worker.fetch(new Request("https://example.com/api/ranking"), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, []);
});

await test("/api/ranking: D1クエリが失敗した場合は500エラーを返す（技術的詳細は含めない）", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const fakeDb = makeFakeD1Binding({ shouldThrow: true });
  const res = await worker.fetch(new Request("https://example.com/api/ranking"), { DB: fakeDb });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.ok(body.error);
});

await test("/api/ranking: 他の既存エンドポイント(/api/meta)は引き続きKVから正しく返す（回帰確認）", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const fakeKv = {
    async get(key) {
      if (key === "meta") return JSON.stringify({ cutoffDate: "2026-09-19" });
      return null;
    },
  };
  const res = await worker.fetch(new Request("https://example.com/api/meta"), { STOCK_KV: fakeKv });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.cutoffDate, "2026-09-19");
});

console.log("[test] worker/src/index.js (/api/stocks/:code, /api/stocks/:code/prices)");

function makeFakeKv(store) {
  return {
    async get(key) {
      return Object.prototype.hasOwnProperty.call(store, key) ? JSON.stringify(store[key]) : null;
    },
  };
}

await test("/api/stocks/:code: KVの基本情報とD1の最新AI評価をまとめて返す", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const kv = makeFakeKv({
    stocks: [{ code: "7203", name: "トヨタ自動車", market: "プライム", price: 2800, dataAsOf: "2026-09-19" }],
  });
  const db = makeFakeD1Binding({
    evaluationRow: {
      code: "7203", stock_name: "トヨタ自動車", score: 90, rating: "BUY", risk: "MEDIUM",
      expected_return: 3.2, expected_holding_days: 5, upside_probability: 65, downside_risk: 30,
      confidence: 70, reasoning: "r", summary: "s", positive_factors: '["a"]', negative_factors: "[]",
      evaluation_date: "2026-09-20", data_as_of_date: "2026-09-19", generated_at: "2026-09-20T06:00:00Z",
      price_at_evaluation: 2800,
    },
  });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/7203"), { STOCK_KV: kv, DB: db });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.code, "7203");
  assert.equal(body.name, "トヨタ自動車");
  assert.equal(body.market, "プライム");
  assert.equal(body.price, 2800);
  assert.ok(body.latestEvaluation);
  assert.equal(body.latestEvaluation.rating, "BUY");
  assert.equal(body.latestEvaluation.risk, "MEDIUM");
  assert.equal(body.latestEvaluation.expectedHoldingDays, 5);
  assert.deepEqual(body.latestEvaluation.positiveFactors, ["a"]);
});

await test("/api/stocks/:code: Gemini未分析の銘柄はlatestEvaluation:nullで200を返す", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const kv = makeFakeKv({
    stocks: [{ code: "9999", name: "テスト銘柄", market: "スタンダード", price: 100, dataAsOf: "2026-09-19" }],
  });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/9999"), {
    STOCK_KV: kv,
    DB: makeFakeD1Binding({ evaluationRow: null }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).latestEvaluation, null);
});

await test("/api/stocks/:code: 存在しない銘柄コードは404", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const res = await worker.fetch(new Request("https://example.com/api/stocks/0000"), {
    STOCK_KV: makeFakeKv({ stocks: [] }),
    DB: makeFakeD1Binding(),
  });
  assert.equal(res.status, 404);
});

await test("/api/stocks/:code: D1クエリ失敗時も基本情報は200・latestEvaluationはnull", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const kv = makeFakeKv({
    stocks: [{ code: "7203", name: "トヨタ自動車", market: "プライム", price: 2800, dataAsOf: "2026-09-19" }],
  });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/7203"), {
    STOCK_KV: kv,
    DB: makeFakeD1Binding({ shouldThrowFirst: true }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.code, "7203");
  assert.equal(body.latestEvaluation, null);
});

await test("/api/stocks/:code: env.DB未接続でも基本情報は200で返す", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const kv = makeFakeKv({
    stocks: [{ code: "7203", name: "トヨタ自動車", market: "プライム", price: 2800, dataAsOf: "2026-09-19" }],
  });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/7203"), { STOCK_KV: kv });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).latestEvaluation, null);
});

await test("/api/stocks/:code/prices: D1のstock_pricesを日付昇順で返す", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = makeFakeD1Binding({
    priceRows: [
      { date: "2026-09-18", open: null, high: 2820, low: 2780, close: 2800, volume: 1000000 },
      { date: "2026-09-19", open: null, high: 2850, low: 2790, close: 2830, volume: 1200000 },
    ],
  });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/7203/prices"), {
    DB: db,
    STOCK_KV: makeFakeKv({}),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.length, 2);
  assert.equal(body[0].date, "2026-09-18");
  assert.equal(body[1].close, 2830);
});

await test("/api/stocks/:code/prices: D1に無ければKVのprices:{code}にフォールバックする", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const kv = makeFakeKv({ "prices:9999": [{ date: "2026-09-19", close: 100, volume: 500 }] });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/9999/prices"), {
    DB: makeFakeD1Binding({ priceRows: [] }),
    STOCK_KV: kv,
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.length, 1);
  assert.equal(body[0].close, 100);
});

await test("/api/stocks/:code/prices: D1クエリ失敗時もKVへフォールバックする", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const kv = makeFakeKv({ "prices:7203": [{ date: "2026-09-19", close: 2800, volume: 100 }] });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/7203/prices"), {
    DB: makeFakeD1Binding({ shouldThrowAll: true }),
    STOCK_KV: kv,
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).length, 1);
});

await test("/api/stocks/:code/prices: env.DB未接続でもKVから返す（既存の振る舞いを維持）", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const kv = makeFakeKv({ "prices:7203": [{ date: "2026-09-19", close: 2800, volume: 100 }] });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/7203/prices"), { STOCK_KV: kv });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).length, 1);
});

await test("/api/stocks/:code/prices: D1・KVともデータが無ければ空配列", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const res = await worker.fetch(new Request("https://example.com/api/stocks/0000/prices"), {
    DB: makeFakeD1Binding({ priceRows: [] }),
    STOCK_KV: makeFakeKv({}),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});

await test("/api/stocks/:code/analysis: 引き続きKVベースのまま動作する（回帰確認）", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const kv = makeFakeKv({ "analysis:7203": { code: "7203", rating: "BUY" } });
  const res = await worker.fetch(new Request("https://example.com/api/stocks/7203/analysis"), { STOCK_KV: kv });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).rating, "BUY");
});

console.log("[test] worker/src/index.js (/api/trades, /api/holdings)");

/**
 * trades配列を保持するインメモリD1モック。POST/GET(trades)・holdings計算用の最小限のみ再現する。
 */
function makeFakeTradesD1({ trades = [], latestEvaluationIdByCode = {}, latestEvaluationRowByCode = {} } = {}) {
  const state = { trades: [...trades], nextId: (Math.max(0, ...trades.map((t) => t.id)) || 0) + 1 };
  return {
    prepare(sql) {
      const statement = {
        sql,
        args: [],
        bind(...args) {
          statement.args = args;
          return statement;
        },
        async first() {
          if (sql.includes("SELECT id FROM ai_evaluations")) {
            const id = latestEvaluationIdByCode[statement.args[0]];
            return id ? { id } : null;
          }
          if (sql.includes("FROM ai_evaluations")) {
            return latestEvaluationRowByCode[statement.args[0]] ?? null;
          }
          return null;
        },
        async all() {
          if (sql.includes("FROM ai_evaluations") && sql.includes("WHERE ae.code = ?")) {
            // 銘柄ごとのAI評価(新しい順)。最新と、その1つ前の評価を取得するクエリ
            const row = latestEvaluationRowByCode[statement.args[0]];
            return { results: row ? [row] : [] };
          }
          if (sql.includes("FROM trades")) {
            const codeFilter = sql.includes("WHERE t.code = ?") ? statement.args[0] : null;
            const rows = state.trades
              .filter((t) => !codeFilter || t.code === codeFilter)
              .sort((a, b) => (a.transaction_date < b.transaction_date ? -1 : a.transaction_date > b.transaction_date ? 1 : a.id - b.id));
            return { results: rows };
          }
          return { results: [] };
        },
        async run() {
          if (sql.includes("INSERT INTO trades")) {
            const [code, transaction_type, transaction_date, quantity, price, amount, memo, purchase_evaluation_id, created_at] = statement.args;
            const row = { id: state.nextId++, code, transaction_type, transaction_date, quantity, price, amount, memo, purchase_evaluation_id, created_at, stock_name: null };
            state.trades.push(row);
            return { meta: { last_row_id: row.id } };
          }
          return { meta: { last_row_id: 1 } };
        },
      };
      return statement;
    },
  };
}

const STOCKS_FIXTURE = [
  { code: "7203", name: "トヨタ自動車", market: "プライム", price: 2800, dataAsOf: "2026-09-19" },
];

await test("POST /api/trades: buy登録で最新AI評価が自動で紐付く", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = makeFakeTradesD1({ latestEvaluationIdByCode: { "7203": 42 } });
  const req = new Request("https://example.com/api/trades", {
    method: "POST",
    body: JSON.stringify({ code: "7203", transactionType: "buy", quantity: 100, price: 2800, transactionDate: "2026-09-01" }),
  });
  const res = await worker.fetch(req, { DB: db, STOCK_KV: makeFakeKv({ stocks: STOCKS_FIXTURE }) });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.purchaseEvaluationId, 42);
  assert.equal(body.amount, 280000);
});

await test("POST /api/trades: 保有数量を超えるsellは400", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = makeFakeTradesD1({
    trades: [{ id: 1, code: "7203", transaction_type: "buy", transaction_date: "2026-09-01", quantity: 100, price: 2800, amount: 280000, memo: null, purchase_evaluation_id: null, created_at: "t" }],
  });
  const req = new Request("https://example.com/api/trades", {
    method: "POST",
    body: JSON.stringify({ code: "7203", transactionType: "sell", quantity: 200, price: 2900, transactionDate: "2026-09-10" }),
  });
  const res = await worker.fetch(req, { DB: db, STOCK_KV: makeFakeKv({ stocks: STOCKS_FIXTURE }) });
  assert.equal(res.status, 400);
});

await test("POST /api/trades: 不正な入力(quantity<=0, 不正なtransactionType)は400", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = makeFakeTradesD1({});
  const req1 = new Request("https://example.com/api/trades", {
    method: "POST",
    body: JSON.stringify({ code: "7203", transactionType: "buy", quantity: 0, price: 2800, transactionDate: "2026-09-01" }),
  });
  assert.equal((await worker.fetch(req1, { DB: db, STOCK_KV: makeFakeKv({ stocks: STOCKS_FIXTURE }) })).status, 400);

  const req2 = new Request("https://example.com/api/trades", {
    method: "POST",
    body: JSON.stringify({ code: "7203", transactionType: "hoge", quantity: 10, price: 100, transactionDate: "2026-09-01" }),
  });
  assert.equal((await worker.fetch(req2, { DB: db, STOCK_KV: makeFakeKv({ stocks: STOCKS_FIXTURE }) })).status, 400);
});

await test("POST /api/trades: stocks一覧に存在しない銘柄コードは400(buy/sell共通、D1にも登録されない)", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = makeFakeTradesD1({});
  const reqBuy = new Request("https://example.com/api/trades", {
    method: "POST",
    body: JSON.stringify({ code: "7023", transactionType: "buy", quantity: 20, price: 2000, transactionDate: "2026-09-19" }),
  });
  const resBuy = await worker.fetch(reqBuy, { DB: db, STOCK_KV: makeFakeKv({ stocks: STOCKS_FIXTURE }) });
  assert.equal(resBuy.status, 400);
  assert.ok((await resBuy.json()).error.includes("銘柄コードが存在しません"));

  const reqSell = new Request("https://example.com/api/trades", {
    method: "POST",
    body: JSON.stringify({ code: "7023", transactionType: "sell", quantity: 10, price: 2000, transactionDate: "2026-09-19" }),
  });
  const resSell = await worker.fetch(reqSell, { DB: db, STOCK_KV: makeFakeKv({ stocks: STOCKS_FIXTURE }) });
  assert.equal(resSell.status, 400);
});

await test("POST /api/trades: 実在する銘柄コードは今まで通り登録できる（回帰確認）", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = makeFakeTradesD1({});
  const req = new Request("https://example.com/api/trades", {
    method: "POST",
    body: JSON.stringify({ code: "7203", transactionType: "buy", quantity: 100, price: 2800, transactionDate: "2026-09-19" }),
  });
  const res = await worker.fetch(req, { DB: db, STOCK_KV: makeFakeKv({ stocks: STOCKS_FIXTURE }) });
  assert.equal(res.status, 201);
});

await test("GET /api/trades: 移動平均法で実現損益・含み損益が正しく計算される", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  // 100株@2000円 → 100株@2400円(平均2200円) → 50株を2500円で売却 → 実現損益=(2500-2200)*50=15000
  const db = makeFakeTradesD1({
    trades: [
      { id: 1, code: "7203", transaction_type: "buy", transaction_date: "2026-08-01", quantity: 100, price: 2000, amount: 200000, memo: null, purchase_evaluation_id: 10, created_at: "t1" },
      { id: 2, code: "7203", transaction_type: "buy", transaction_date: "2026-08-15", quantity: 100, price: 2400, amount: 240000, memo: null, purchase_evaluation_id: 11, created_at: "t2" },
      { id: 3, code: "7203", transaction_type: "sell", transaction_date: "2026-09-01", quantity: 50, price: 2500, amount: 125000, memo: null, purchase_evaluation_id: null, created_at: "t3" },
    ],
  });
  const kv = makeFakeKv({ stocks: [{ code: "7203", name: "トヨタ自動車", price: 2800 }] });
  const res = await worker.fetch(new Request("https://example.com/api/trades"), { DB: db, STOCK_KV: kv });
  assert.equal(res.status, 200);
  const body = await res.json();
  const sellRow = body.find((t) => t.id === 3);
  assert.equal(sellRow.pnlType, "realized");
  assert.equal(sellRow.pnl, 15000);
  assert.equal(sellRow.win, true);
  const buyRow1 = body.find((t) => t.id === 1);
  assert.equal(buyRow1.pnl, (2800 - 2000) * 100);
});

await test("GET /api/trades: env.DB未接続時は空配列（回帰確認）", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const res = await worker.fetch(new Request("https://example.com/api/trades"), {});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});

await test("GET /api/holdings: 保有数量0(全部売却済み)の銘柄は含まれない", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = makeFakeTradesD1({
    trades: [
      { id: 1, code: "7203", transaction_type: "buy", transaction_date: "2026-08-01", quantity: 100, price: 2000, amount: 200000, memo: null, purchase_evaluation_id: null, created_at: "t1" },
      { id: 2, code: "7203", transaction_type: "sell", transaction_date: "2026-09-01", quantity: 100, price: 2500, amount: 250000, memo: null, purchase_evaluation_id: null, created_at: "t2" },
    ],
  });
  const res = await worker.fetch(new Request("https://example.com/api/holdings"), { DB: db, STOCK_KV: makeFakeKv({ stocks: [] }) });
  assert.deepEqual(await res.json(), []);
});

await test("GET /api/holdings: 平均取得価格・評価損益・最新AI評価が正しく含まれる", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = makeFakeTradesD1({
    trades: [
      { id: 1, code: "7203", transaction_type: "buy", transaction_date: "2026-08-01", quantity: 100, price: 2000, amount: 200000, memo: null, purchase_evaluation_id: null, created_at: "t1" },
      { id: 2, code: "7203", transaction_type: "buy", transaction_date: "2026-08-15", quantity: 100, price: 2400, amount: 240000, memo: null, purchase_evaluation_id: null, created_at: "t2" },
    ],
    latestEvaluationRowByCode: {
      "7203": {
        code: "7203", stock_name: "トヨタ自動車", score: 88, rating: "BUY", risk: "LOW",
        expected_return: 2.5, expected_holding_days: 4, upside_probability: 60, downside_risk: 20,
        confidence: 75, reasoning: "r", summary: "s", positive_factors: "[]", negative_factors: "[]",
        evaluation_date: "2026-09-20", data_as_of_date: "2026-09-19", generated_at: "2026-09-20T06:00:00Z",
        price_at_evaluation: 2100,
      },
    },
  });
  const kv = makeFakeKv({ stocks: [{ code: "7203", name: "トヨタ自動車", price: 2800 }] });
  const res = await worker.fetch(new Request("https://example.com/api/holdings"), { DB: db, STOCK_KV: kv });
  const body = await res.json();
  assert.equal(body.length, 1);
  assert.equal(body[0].quantity, 200);
  assert.equal(body[0].avgCost, 2200);
  assert.equal(body[0].unrealizedPnl, (2800 - 2200) * 200);
  assert.ok(body[0].latestEvaluation);
  assert.equal(body[0].latestEvaluation.rating, "BUY");
});

await test("/api/ranking は引き続き正常動作する（trades追加後の回帰確認）", async () => {
  const worker = (await import("../worker/src/index.js")).default;
  const db = { prepare: () => ({ bind: function () { return this; }, all: async () => ({ results: [] }) }) };
  const res = await worker.fetch(new Request("https://example.com/api/ranking"), { DB: db });
  assert.equal(res.status, 200);
});

console.log("[test] d1Repository.js (Phase3: 保有銘柄の日次再評価)");

await test("fetchHeldCodes: 移動平均法で保有数量>0の銘柄コードのみ返す", async () => {
  const { fetchHeldCodes } = await import("../src/d1Repository.js");
  const rows = [
    { id: 1, code: "7203", transaction_type: "buy", transaction_date: "2026-08-01", quantity: 100, price: 2000 },
    { id: 2, code: "7203", transaction_type: "sell", transaction_date: "2026-09-01", quantity: 100, price: 2500 },
    { id: 3, code: "6758", transaction_type: "buy", transaction_date: "2026-08-05", quantity: 50, price: 3000 },
  ];
  const held = await fetchHeldCodes({ async query() { return rows; } });
  assert.deepEqual([...held].sort(), ["6758"]);
});

await test("fetchHeldCodes: 取引が無ければ空配列", async () => {
  const { fetchHeldCodes } = await import("../src/d1Repository.js");
  const held = await fetchHeldCodes({ async query() { return []; } });
  assert.deepEqual(held, []);
});

console.log("[test] pipeline.js (Phase3: selectHeldExtraCandidates)");

await test("保有銘柄は再評価対象になる", async () => {
  const { selectHeldExtraCandidates } = await import("../src/pipeline.js");
  const featureByCode = new Map([["1301", { code: "1301", price: 4000 }]]);
  const { heldExtraCandidates } = selectHeldExtraCandidates(["1301"], new Set(), featureByCode);
  assert.equal(heldExtraCandidates.length, 1);
  assert.equal(heldExtraCandidates[0].code, "1301");
});

await test("保有していない銘柄は対象にならない(heldCodesに無ければ何も追加されない)", async () => {
  const { selectHeldExtraCandidates } = await import("../src/pipeline.js");
  const featureByCode = new Map([
    ["1301", { code: "1301" }],
    ["7203", { code: "7203" }],
  ]);
  // heldCodesには1301のみ渡す → featureByCodeに7203があっても対象にならない
  const { heldExtraCandidates } = selectHeldExtraCandidates(["1301"], new Set(), featureByCode);
  assert.deepEqual(heldExtraCandidates.map((c) => c.code), ["1301"]);
});

await test("通常候補と保有銘柄が重複してもGeminiへ重複追加しない", async () => {
  const { selectHeldExtraCandidates } = await import("../src/pipeline.js");
  const featureByCode = new Map([
    ["7203", { code: "7203" }],
    ["1301", { code: "1301" }],
  ]);
  // 7203は通常候補にも保有銘柄にも含まれる → heldExtraには追加されない(重複回避)
  const { heldExtraCandidates, duplicateCount } = selectHeldExtraCandidates(
    ["7203", "1301"],
    new Set(["7203"]),
    featureByCode
  );
  assert.deepEqual(heldExtraCandidates.map((c) => c.code), ["1301"]);
  assert.equal(duplicateCount, 1);
});

await test("保有銘柄が0件でも正常終了する(空配列を返す)", async () => {
  const { selectHeldExtraCandidates } = await import("../src/pipeline.js");
  const result = selectHeldExtraCandidates([], new Set(["7203"]), new Map());
  assert.deepEqual(result.heldExtraCandidates, []);
  assert.deepEqual(result.missingFeatureCodes, []);
  assert.equal(result.duplicateCount, 0);
});

await test("当日の特徴量が無い保有銘柄はスキップされる(missingFeatureCodesに計上)", async () => {
  const { selectHeldExtraCandidates } = await import("../src/pipeline.js");
  const { heldExtraCandidates, missingFeatureCodes } = selectHeldExtraCandidates(
    ["0000"], // featureByCodeに存在しないコード
    new Set(),
    new Map()
  );
  assert.deepEqual(heldExtraCandidates, []);
  assert.deepEqual(missingFeatureCodes, ["0000"]);
});

await test("saveEvaluationIncremental: heldExtraCodesに含まれる銘柄はsource:holding、それ以外はsource:pipeline", async () => {
  process.env.CF_ACCOUNT_ID = "acc";
  process.env.CF_D1_DATABASE_ID = "db";
  process.env.CF_API_TOKEN = "tok";
  const originalFetch = global.fetch;
  const capturedBodies = [];
  global.fetch = async (url, opts) => {
    capturedBodies.push(JSON.parse(opts.body));
    return new Response(
      JSON.stringify({ success: true, result: [{ results: [], meta: { last_row_id: 1 } }] }),
      { status: 200 }
    );
  };
  try {
    const { saveEvaluationIncremental } = await import("../src/pipelineD1.js");
    const { D1Client } = await import("../src/d1.js");
    const d1 = new D1Client({ accountId: "acc", databaseId: "db", apiToken: "tok" });
    const meta = { predictionExecutedAt: "2026-09-21T06:00:00Z", cutoffDate: "2026-09-19" };
    const heldExtraCodes = new Set(["1301"]);
    await saveEvaluationIncremental(d1, meta, { code: "7203", score: 80, positiveFactors: [], negativeFactors: [] }, heldExtraCodes);
    await saveEvaluationIncremental(d1, meta, { code: "1301", score: 60, positiveFactors: [], negativeFactors: [] }, heldExtraCodes);
    const inserts = capturedBodies.filter((b) => b.sql.includes("INSERT INTO ai_evaluations"));
    assert.equal(inserts.find((b) => b.params[0] === "7203").params[17], "pipeline");
    assert.equal(inserts.find((b) => b.params[0] === "1301").params[17], "holding");
  } finally {
    global.fetch = originalFetch;
  }
});

await test("saveEvaluationIncremental: heldExtraCodes省略時は全てsource:pipeline（既存動作の回帰確認）", async () => {
  process.env.CF_ACCOUNT_ID = "acc";
  process.env.CF_D1_DATABASE_ID = "db";
  process.env.CF_API_TOKEN = "tok";
  const originalFetch = global.fetch;
  const capturedBodies = [];
  global.fetch = async (url, opts) => {
    capturedBodies.push(JSON.parse(opts.body));
    return new Response(
      JSON.stringify({ success: true, result: [{ results: [], meta: { last_row_id: 1 } }] }),
      { status: 200 }
    );
  };
  try {
    const { saveEvaluationIncremental } = await import("../src/pipelineD1.js");
    const { D1Client } = await import("../src/d1.js");
    const d1 = new D1Client({ accountId: "acc", databaseId: "db", apiToken: "tok" });
    await saveEvaluationIncremental(
      d1,
      { predictionExecutedAt: "2026-09-21T06:00:00Z", cutoffDate: "2026-09-19" },
      { code: "7203", score: 80, positiveFactors: [], negativeFactors: [] },
      undefined
    );
    const insert = capturedBodies.find((b) => b.sql.includes("INSERT INTO ai_evaluations"));
    assert.equal(insert.params[17], "pipeline");
  } finally {
    global.fetch = originalFetch;
  }
});

console.log("[test] gemini.js (Phase: 1銘柄1リクエスト・リトライ・出力検証・日次上限)");

function makeGeminiFeature(code, overrides = {}) {
  return { code, name: null, price: 1000, dataAsOf: "2026-09-19", sma5: 990, rsi14: 55, financials: null, ...overrides };
}
function geminiJsonResponse(bodyObj, status = 200, headers = {}) {
  const envelope = { candidates: [{ content: { parts: [{ text: JSON.stringify(bodyObj) }] } }] };
  return new Response(status === 200 ? JSON.stringify(envelope) : JSON.stringify({ error: bodyObj }), { status, headers });
}
const validGeminiResult = (code) => ({
  code, tradeable: true, score: 80, rating: "BUY", expectedReturn: 3.5, expectedHoldingDays: 5, risk: "MEDIUM",
  upsideProbability: 60, downsideRisk: 30, stance: "positive", reasoning: "r", summary: "s",
  positiveFactors: [], negativeFactors: [], confidence: 70,
});

const geminiOriginalIntervalMs = config.GEMINI.requestIntervalMs;
const geminiOriginalBackoffMs = config.GEMINI.retryBackoffBaseMs;
config.GEMINI.requestIntervalMs = 1;
config.GEMINI.retryBackoffBaseMs = 1;

await test("analyzeCandidates: 1銘柄=1リクエストで、他銘柄のコードが混ざらない", async () => {
  const originalFetch = global.fetch;
  const { analyzeCandidates } = await import("../src/gemini.js");
  const prompts = [];
  global.fetch = async (url, opts) => {
    const text = JSON.parse(opts.body).contents[0].parts[0].text;
    prompts.push(text);
    return geminiJsonResponse(validGeminiResult(text.match(/銘柄コード (\w+)/)[1]));
  };
  try {
    const results = await analyzeCandidates(
      "key",
      [makeGeminiFeature("1001"), makeGeminiFeature("1002")],
      { cutoffDate: "2026-09-19", predictionExecutedAt: "t" }
    );
    assert.equal(prompts.length, 2);
    assert.equal(results.length, 2);
    assert.ok(prompts[0].includes("1001") && !prompts[0].includes("1002"));
  } finally {
    global.fetch = originalFetch;
  }
});

await test("保有銘柄のプロンプトは「新規に買う価値があるか」のHOLD/SELL 2択で、増し玉(BUY)を選ばせない。新規候補のプロンプトは変わらない", async () => {
  const { buildPrompt } = await import("../src/gemini.js");
  const held = buildPrompt(makeGeminiFeature("3001", { isHeld: true, cutoffDate: "2026-12-04" }));
  assert.ok(held.includes('"decision": "HOLD" | "SELL"'));
  assert.ok(!held.includes('"BUY" | "HOLD" | "SELL"'));
  assert.ok(held.includes("保有していなかったとして"));
  assert.ok(held.includes("新規に買う価値があるか"));
  assert.ok(held.includes('"BUY"は使わないでください'));
  assert.ok(held.includes("必ず\"HOLD\"か\"SELL\"のどちらかに決めてください"));
  assert.ok(held.includes("銘柄コード 3001 1社のみ"));
  // 足切り(tradeable)は保有銘柄には使わない
  assert.ok(!held.includes("tradeable"));

  const fresh = buildPrompt(makeGeminiFeature("3002", { isHeld: false, cutoffDate: "2026-12-04" }));
  assert.ok(fresh.includes('"tradeable": false'));
  assert.ok(fresh.includes('"decision": "BUY"'));
  assert.ok(!fresh.includes('"HOLD" | "SELL"'));
});

await test("normalizeRating: 保有銘柄ではBUYをHOLD(保有継続)として扱い、HOLD/SELLはそのまま。新規候補の扱いは変わらない", async () => {
  const { normalizeRating } = await import("../src/gemini.js");
  assert.equal(normalizeRating({ decision: "BUY" }, { held: true }), "HOLD");
  assert.equal(normalizeRating({ rating: "buy" }, { held: true }), "HOLD");
  assert.equal(normalizeRating({ stance: "positive" }, { held: true }), "HOLD");
  assert.equal(normalizeRating({ decision: "HOLD" }, { held: true }), "HOLD");
  assert.equal(normalizeRating({ decision: "SELL" }, { held: true }), "SELL");
  assert.equal(normalizeRating({ stance: "negative" }, { held: true }), "SELL");
  // 新規候補・既存の呼び方は従来どおり
  assert.equal(normalizeRating({ decision: "BUY" }), "BUY");
  assert.equal(normalizeRating({ decision: "BUY" }, { held: false }), "BUY");
  assert.equal(normalizeRating({ stance: "positive" }), "BUY");
});

await test("analyzeWithGemini(保有銘柄): SELL/HOLDはそのまま保存用の結果になり、BUYが返ってもHOLDにする(tradeable無しでも検証を通る)", async () => {
  const originalFetch = global.fetch;
  const { analyzeWithGemini } = await import("../src/gemini.js");
  const held = (code, decision) => ({
    code, decision, score: 40, risk: "HIGH", expectedReturn: -1.2, expectedHoldingDays: 3,
    upsideProbability: 35, downsideRisk: 60, confidence: 55,
  });
  try {
    for (const [code, decision, expected] of [["4001", "SELL", "SELL"], ["4002", "HOLD", "HOLD"], ["4003", "BUY", "HOLD"]]) {
      global.fetch = async () => geminiJsonResponse(held(code, decision));
      const outcome = await analyzeWithGemini("key", makeGeminiFeature(code, { isHeld: true }));
      assert.equal(outcome.success, true, `${decision}`);
      assert.equal(outcome.result.rating, expected, `${decision} -> ${expected}`);
      assert.equal(outcome.result.score, 40);
      assert.equal(outcome.result.expectedReturn, -1.2);
    }
    // 新規候補は従来どおりBUYのまま
    global.fetch = async () => geminiJsonResponse(validGeminiResult("4004"));
    const fresh = await analyzeWithGemini("key", makeGeminiFeature("4004"));
    assert.equal(fresh.result.rating, "BUY");
  } finally {
    global.fetch = originalFetch;
  }
});

await test("429: リトライ後成功する / リトライ上限で失敗扱いになる(無限リトライしない)", async () => {
  const originalFetch = global.fetch;
  const { analyzeWithGemini } = await import("../src/gemini.js");
  let callCount = 0;
  global.fetch = async () => {
    callCount++;
    if (callCount === 1) return geminiJsonResponse({ message: "rate limited" }, 429);
    return geminiJsonResponse(validGeminiResult("2001"));
  };
  try {
    const outcome = await analyzeWithGemini("key", makeGeminiFeature("2001"));
    assert.equal(outcome.success, true);
    assert.equal(outcome.attempts, 2);
  } finally {
    global.fetch = originalFetch;
  }

  callCount = 0;
  global.fetch = async () => {
    callCount++;
    return geminiJsonResponse({ message: "rate limited" }, 429);
  };
  try {
    const outcome = await analyzeWithGemini("key", makeGeminiFeature("2002"));
    assert.equal(outcome.success, false);
    assert.equal(callCount, 1 + config.GEMINI.maxRetries);
  } finally {
    global.fetch = originalFetch;
  }
});

await test("503もリトライ対象、429/503以外は即座に失敗扱い(リトライしない)", async () => {
  const originalFetch = global.fetch;
  const { analyzeWithGemini } = await import("../src/gemini.js");
  let callCount = 0;
  global.fetch = async () => {
    callCount++;
    return geminiJsonResponse({ message: "unavailable" }, 503);
  };
  try {
    const outcome = await analyzeWithGemini("key", makeGeminiFeature("2003"));
    assert.equal(outcome.statusCounts.status503, 1 + config.GEMINI.maxRetries);
  } finally {
    global.fetch = originalFetch;
  }

  callCount = 0;
  global.fetch = async () => {
    callCount++;
    return geminiJsonResponse({ message: "server error" }, 500);
  };
  try {
    await analyzeWithGemini("key", makeGeminiFeature("2004"));
    assert.equal(callCount, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

await test("JSON不正・銘柄コード不一致・score範囲外・score欠落はいずれも失敗扱い", async () => {
  const originalFetch = global.fetch;
  const { analyzeWithGemini } = await import("../src/gemini.js");

  global.fetch = async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "壊れたJSON{{{" }] } }] }), { status: 200 });
  try {
    assert.equal((await analyzeWithGemini("key", makeGeminiFeature("3001"))).success, false);
  } finally {
    global.fetch = originalFetch;
  }

  global.fetch = async () => geminiJsonResponse(validGeminiResult("9999")); // コード不一致
  try {
    const outcome = await analyzeWithGemini("key", makeGeminiFeature("3002"));
    assert.equal(outcome.success, false);
    assert.ok(outcome.validationErrors.some((e) => e.includes("銘柄コード不一致")));
  } finally {
    global.fetch = originalFetch;
  }

  global.fetch = async () => geminiJsonResponse({ ...validGeminiResult("3003"), score: 200 });
  try {
    assert.equal((await analyzeWithGemini("key", makeGeminiFeature("3003"))).success, false);
  } finally {
    global.fetch = originalFetch;
  }

  const missingScore = { ...validGeminiResult("3004") };
  delete missingScore.score;
  global.fetch = async () => geminiJsonResponse(missingScore);
  try {
    assert.equal((await analyzeWithGemini("key", makeGeminiFeature("3004"))).success, false);
  } finally {
    global.fetch = originalFetch;
  }
});

await test("Geminiが独自のpriceを返しても、こちらのfeature.priceが常に優先される(汚染防止)", async () => {
  const originalFetch = global.fetch;
  const { analyzeWithGemini } = await import("../src/gemini.js");
  global.fetch = async () => geminiJsonResponse({ ...validGeminiResult("4001"), price: 999999 });
  try {
    const outcome = await analyzeWithGemini("key", makeGeminiFeature("4001", { price: 1234 }));
    assert.equal(outcome.success, true);
    assert.equal(outcome.result.price, 1234);
  } finally {
    global.fetch = originalFetch;
  }
});

await test("1銘柄目の失敗で処理全体が中断しない", async () => {
  const originalFetch = global.fetch;
  const { analyzeCandidates } = await import("../src/gemini.js");
  global.fetch = async (url, opts) => {
    const code = JSON.parse(opts.body).contents[0].parts[0].text.match(/銘柄コード (\w+)/)[1];
    if (code === "5001") return geminiJsonResponse({ message: "err" }, 500);
    return geminiJsonResponse(validGeminiResult(code));
  };
  try {
    const results = await analyzeCandidates(
      "key",
      [makeGeminiFeature("5001"), makeGeminiFeature("5002")],
      { cutoffDate: "2026-09-19", predictionExecutedAt: "t" }
    );
    assert.deepEqual(results.map((r) => r.code), ["5002"]);
  } finally {
    global.fetch = originalFetch;
  }
});

await test("dailyRequestLimitに達したら残りの銘柄には着手しない", async () => {
  const original = config.GEMINI.dailyRequestLimit;
  config.GEMINI.dailyRequestLimit = 1;
  const originalFetch = global.fetch;
  const { analyzeCandidates } = await import("../src/gemini.js");
  let callCount = 0;
  global.fetch = async (url, opts) => {
    callCount++;
    const code = JSON.parse(opts.body).contents[0].parts[0].text.match(/銘柄コード (\w+)/)[1];
    return geminiJsonResponse(validGeminiResult(code));
  };
  try {
    const results = await analyzeCandidates(
      "key",
      [makeGeminiFeature("6001"), makeGeminiFeature("6002"), makeGeminiFeature("6003")],
      { cutoffDate: "2026-09-19", predictionExecutedAt: "t" }
    );
    assert.equal(callCount, 1);
    assert.equal(results.length, 1);
  } finally {
    global.fetch = originalFetch;
    config.GEMINI.dailyRequestLimit = original;
  }
});

await test("onCandidateCompleteフックが成功/失敗それぞれで正しい情報とともに呼ばれる(D1即時保存用)", async () => {
  const originalFetch = global.fetch;
  const { analyzeCandidates } = await import("../src/gemini.js");
  global.fetch = async (url, opts) => {
    const code = JSON.parse(opts.body).contents[0].parts[0].text.match(/銘柄コード (\w+)/)[1];
    if (code === "7002") return geminiJsonResponse({ message: "err" }, 500);
    return geminiJsonResponse(validGeminiResult(code));
  };
  const outcomes = [];
  try {
    await analyzeCandidates(
      "key",
      [makeGeminiFeature("7001"), makeGeminiFeature("7002")],
      { cutoffDate: "2026-09-19", predictionExecutedAt: "t" },
      { onCandidateComplete: (o) => outcomes.push(o) }
    );
    assert.equal(outcomes.length, 2);
    assert.equal(outcomes[0].success, true);
    assert.equal(outcomes[1].success, false);
  } finally {
    global.fetch = originalFetch;
  }
});

console.log("[test] pipeline.js (buildCombinedCandidates: 保有銘柄を先頭にまとめる)");

await test("buildCombinedCandidates: 通常候補と重複した保有銘柄も先頭へ移し、それぞれの順序は保ち、二重に送らない", async () => {
  const { buildCombinedCandidates } = await import("../src/pipeline.js");
  const cand = (code) => ({ code });
  const extra = [cand("1111"), cand("2222")]; // 追加分(通常候補に含まれない保有銘柄)
  const normal = [cand("3001"), cand("3002"), cand("3003"), cand("3004"), cand("3005")]; // 3003・3005は保有(重複ケース)
  const held = new Set(["1111", "2222", "3003", "3005"]);
  const combined = buildCombinedCandidates(extra, normal, held);
  assert.deepEqual(
    combined.map((c) => c.code),
    ["1111", "2222", "3003", "3005", "3001", "3002", "3004"]
  );
  assert.deepEqual(
    combined.map((c) => c.isHeld),
    [true, true, true, true, false, false, false]
  );
  assert.equal(new Set(combined.map((c) => c.code)).size, combined.length); // 二重に送らない
});

await test("buildCombinedCandidates: 保有銘柄が無い・すべて保有のときは、元の並びのまま", async () => {
  const { buildCombinedCandidates } = await import("../src/pipeline.js");
  const cand = (code) => ({ code });
  const none = buildCombinedCandidates([], [cand("3001"), cand("3002")], new Set());
  assert.deepEqual(none.map((c) => c.code), ["3001", "3002"]);
  assert.deepEqual(none.map((c) => c.isHeld), [false, false]);
  const all = buildCombinedCandidates([cand("1111")], [cand("3001"), cand("3002")], new Set(["1111", "3001", "3002"]));
  assert.deepEqual(all.map((c) => c.code), ["1111", "3001", "3002"]);
  assert.ok(all.every((c) => c.isHeld));
});

console.log("[test] pipeline.js (Geminiの結果の集計: 成功・除外・失敗・未処理)");

await test("createGeminiTally: 成功・除外・失敗に分け、未処理は送信数から求める(合計は常に送信数と一致する)", async () => {
  const { createGeminiTally } = await import("../src/pipeline.js");
  const tally = createGeminiTally();
  // 除外(買う価値なし)はエラーではない。失敗とは別に数える
  tally.record({ success: true, excluded: false });
  tally.record({ success: true, excluded: false });
  tally.record({ success: false, excluded: true });
  tally.record({ success: false, excluded: true });
  tally.record({ success: false, excluded: true });
  tally.record({ success: false, excluded: false });
  const summary = tally.summarize(10);
  assert.deepEqual(summary, { sent: 10, succeeded: 2, excluded: 3, failed: 1, unprocessed: 4 });
  assert.equal(summary.succeeded + summary.excluded + summary.failed + summary.unprocessed, summary.sent);
  // 何も処理していない場合は、すべて未処理
  assert.deepEqual(createGeminiTally().summarize(3), { sent: 3, succeeded: 0, excluded: 0, failed: 0, unprocessed: 3 });
});

await test("analyzeCandidates + createGeminiTally: 成功・除外・失敗・日次上限による未処理の合計が送信数と一致し、成功数は返された結果の件数と同じ", async () => {
  const originalFetch = global.fetch;
  const originalLimit = config.GEMINI.dailyRequestLimit;
  const { analyzeCandidates } = await import("../src/gemini.js");
  const { createGeminiTally } = await import("../src/pipeline.js");
  global.fetch = async (url, opts) => {
    const code = JSON.parse(opts.body).contents[0].parts[0].text.match(/銘柄コード (\w+)/)[1];
    if (code === "8002") return geminiJsonResponse({ ...validGeminiResult(code), tradeable: false }); // 買う価値なし(除外)
    if (code === "8003") return geminiJsonResponse({ message: "err" }, 500); // 失敗(リトライ対象外)
    return geminiJsonResponse(validGeminiResult(code));
  };
  config.GEMINI.dailyRequestLimit = 4; // 4件処理したところで打ち切る(残りは未処理)
  const tally = createGeminiTally();
  try {
    const candidates = ["8001", "8002", "8003", "8004", "8005", "8006"].map((c) => makeGeminiFeature(c));
    const results = await analyzeCandidates(
      "key",
      candidates,
      { cutoffDate: "2026-09-19", predictionExecutedAt: "t" },
      { onCandidateComplete: (outcome) => tally.record(outcome) }
    );
    const summary = tally.summarize(candidates.length);
    assert.deepEqual(summary, { sent: 6, succeeded: 2, excluded: 1, failed: 1, unprocessed: 2 });
    assert.equal(summary.succeeded, results.length);
    assert.equal(summary.succeeded + summary.excluded + summary.failed + summary.unprocessed, summary.sent);
  } finally {
    global.fetch = originalFetch;
    config.GEMINI.dailyRequestLimit = originalLimit;
  }
});

config.GEMINI.requestIntervalMs = geminiOriginalIntervalMs;
config.GEMINI.retryBackoffBaseMs = geminiOriginalBackoffMs;

console.log(`\n[test] ${passed}件成功`);
console.log("[test] 取得期間(FETCH_LOOKBACK_CALENDAR_DAYS)と、取引日の不足の検知");
// 2026年秋の祝日(取引所の休場日)。62暦日の取得窓では、取引日が40日になり、特徴量に必要な41日に足りず、11/4〜11/20のパイプラインが毎日止まった。
const HOLIDAYS_2026_AUTUMN = new Set(["2026-09-21", "2026-09-22", "2026-09-23", "2026-10-12", "2026-11-03", "2026-11-23"]);
{
  const { weekdayDates, tradingDaysBetween, addDays } = await import("../src/tradingCalendar.js");
  const tradingDays2026 = weekdayDates("2026-06-01", "2026-12-31").filter((d) => !HOLIDAYS_2026_AUTUMN.has(d));
  const windowCount = (cutoff, calendarDays) => tradingDaysBetween(tradingDays2026, addDays(cutoff, -calendarDays), cutoff).length;
  const required = config.FEATURE_LOOKBACK_TRADING_DAYS + 1;

  await test("過去の不具合の再現: 62暦日の取得窓では、2026-11-04〜11-20の基準日で、取引日が必要数(41日)に足りない", () => {
    for (const cutoff of ["2026-11-04", "2026-11-10", "2026-11-20"]) {
      assert.ok(windowCount(cutoff, 62) < required, `${cutoff}: 62暦日で${windowCount(cutoff, 62)}日`);
    }
    assert.equal(windowCount("2026-11-20", 62), 40); // 実際のログの「対象40日」と一致
  });

  await test("現在の設定(80暦日)では、2026年秋のどの営業日の基準日でも、必要数(41日)に余裕(+5日)をもって足りる", () => {
    assert.equal(config.FETCH_LOOKBACK_CALENDAR_DAYS, 80);
    let checked = 0;
    for (const cutoff of weekdayDates("2026-09-01", "2026-12-31")) {
      if (HOLIDAYS_2026_AUTUMN.has(cutoff)) continue;
      assert.ok(windowCount(cutoff, config.FETCH_LOOKBACK_CALENDAR_DAYS) >= required + 5, `${cutoff}: ${windowCount(cutoff, config.FETCH_LOOKBACK_CALENDAR_DAYS)}日`);
      checked++;
    }
    assert.ok(checked > 60);
    assert.equal(windowCount("2026-11-20", config.FETCH_LOOKBACK_CALENDAR_DAYS) >= 51, true);
  });

  await test("どの80連続暦日にも、平日は56日以上ある。祝日・休場が10日あっても46日以上取れる(必要数41日を満たす)", () => {
    for (let startOffset = 0; startOffset < 7; startOffset++) {
      const start = addDays("2026-01-05", startOffset);
      const weekdays = weekdayDates(start, addDays(start, config.FETCH_LOOKBACK_CALENDAR_DAYS)).length;
      assert.ok(weekdays >= 56 && weekdays - 10 >= required, `${start}: 平日${weekdays}日`);
    }
  });
}

await test("取引日が足りないときは、原因(祝日で取引日が減ること)と対処(FETCH_LOOKBACK_CALENDAR_DAYSを増やす)が分かる文を返す。足りているときはnull", async () => {
  const { describeShortPriceHistory } = await import("../src/pipeline.js");
  const required = config.FEATURE_LOOKBACK_TRADING_DAYS + 1;
  assert.equal(describeShortPriceHistory(required), null);
  assert.equal(describeShortPriceHistory(required + 10), null);
  const msg = describeShortPriceHistory(40, { stage: "取得対象の" });
  assert.match(msg, /取得対象の取引日が40日/);
  assert.match(msg, new RegExp(`必要な${required}日`));
  assert.match(msg, /FETCH_LOOKBACK_CALENDAR_DAYS/);
  assert.match(msg, /祝日/);
  assert.match(describeShortPriceHistory(0, { stage: "取得できた" }), /取得できた取引日が0日/);
});

await test("配線: 取得対象の取引日の確認は、J-Quantsへの取得の前に行う。取得後にも、実際に取れた取引日を確認する", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/pipeline.js", import.meta.url), "utf8");
  const before = src.indexOf('describeShortPriceHistory(windowDates.length');
  const fetchCall = src.indexOf("jquants.fetchDailyQuotesForDates(windowDates");
  const after = src.indexOf("describeShortPriceHistory(new Set(rawRows.map");
  assert.ok(before > 0 && fetchCall > before, "取得の前に確認していません");
  assert.ok(after > fetchCall, "取得の後に確認していません");
});

if (process.exitCode) {
  console.error("[test] 失敗したテストがあります");
} else {
  console.log("[test] 全テスト成功");
}
