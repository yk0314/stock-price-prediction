import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  ATR_CUTOFFS,
  BUCKET_REFERENCE,
  bucketOf,
  computeAtrPct,
  computeMovement,
} from "../worker/src/movement.mjs";
import { computeAtrPct as studyAtrPct } from "../src/moveStudy.js";

// ---- 計算 ----------------------------------------------------------------

function rowsFrom(n, { base = 1000, range = 20, drift = 0 } = {}) {
  const rows = [];
  let close = base;
  for (let i = 0; i < n; i++) {
    const open = close;
    close = open + drift;
    rows.push({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, high: Math.max(open, close) + range / 2, low: Math.min(open, close) - range / 2, close });
  }
  return rows;
}

test("ATR%: 手計算と一致する(直近14日の平均TR ÷ 終値)", () => {
  const high = [10, 11, 12, 11, 13, 12];
  const low = [9, 10, 10, 9, 11, 10];
  const close = [9.5, 10.5, 11, 10, 12, 11];
  const rows = high.map((h, i) => ({ date: `d${i}`, high: h, low: low[i], close: close[i] }));
  // 期間3・最新日(t=5): TR3=max(2,|11-11|,|9-11|)=2 / TR4=max(2,|13-10|,|11-10|)=3 / TR5=max(2,|12-12|,|10-12|)=2 → 平均7/3 ÷ 終値11
  assert.ok(Math.abs(computeAtrPct(rows, 3) - 7 / 3 / 11) < 1e-12);
});

test("ATR%: 検証(src/moveStudy.js)と同じ値になる", () => {
  const rows = rowsFrom(40, { base: 2500, range: 60, drift: 3 });
  for (let i = 0; i < rows.length; i += 3) {
    rows[i].high += (i % 7) * 4; // 日によって値幅を変える
    rows[i].low -= (i % 5) * 3;
  }
  const fromStudy = studyAtrPct(
    Float32Array.from(rows.map((r) => r.high)),
    Float32Array.from(rows.map((r) => r.low)),
    Float32Array.from(rows.map((r) => r.close)),
    14
  );
  const t = rows.length - 1;
  assert.ok(Math.abs(computeAtrPct(rows, 14) - fromStudy[t]) < 1e-5, `${computeAtrPct(rows, 14)} vs ${fromStudy[t]}`);
});

test("ATR%: 行が足りない・高値/安値が欠けている・終値が0以下は null(誤った値を出さない)", () => {
  assert.equal(computeAtrPct(rowsFrom(14)), null); // 14行ではTRが13個しかない
  assert.notEqual(computeAtrPct(rowsFrom(15)), null);
  const missing = rowsFrom(20);
  missing[10].high = null;
  assert.equal(computeAtrPct(missing), null);
  const noLow = rowsFrom(20);
  noLow[19].low = undefined;
  assert.equal(computeAtrPct(noLow), null);
  const zeroClose = rowsFrom(20);
  zeroClose[19].close = 0;
  assert.equal(computeAtrPct(zeroClose), null);
  assert.equal(computeAtrPct(null), null);
  assert.equal(computeAtrPct([]), null);
});

test("区分: 区切りちょうどは動かない側。範囲外は両端", () => {
  assert.equal(bucketOf(0.0001), 1);
  assert.equal(bucketOf(0.0141), 1);
  assert.equal(bucketOf(0.01411), 2);
  assert.equal(bucketOf(0.0525), 9);
  assert.equal(bucketOf(0.05251), 10);
  assert.equal(bucketOf(0.5), 10);
  assert.equal(ATR_CUTOFFS.length, 9);
  assert.equal(BUCKET_REFERENCE.length, 10);
  for (let i = 1; i < ATR_CUTOFFS.length; i++) assert.ok(ATR_CUTOFFS[i] > ATR_CUTOFFS[i - 1]);
  // 実績は、動く区分ほど+3%到達が増え、動かない割合が減る
  for (let i = 1; i < BUCKET_REFERENCE.length; i++) {
    assert.ok(BUCKET_REFERENCE[i].reach3Pct > BUCKET_REFERENCE[i - 1].reach3Pct);
    assert.ok(BUCKET_REFERENCE[i].dormantPct < BUCKET_REFERENCE[i - 1].dormantPct);
  }
});

test("動く量: 印(lowMovement)は区分1だけ。基準日と実績を添える", () => {
  const quiet = computeMovement(rowsFrom(20, { base: 1000, range: 8 })); // ATR 約0.8%
  assert.equal(quiet.bucket, 1);
  assert.equal(quiet.lowMovement, true);
  assert.equal(quiet.asOf, "2026-11-20");
  assert.equal(quiet.reference.reach3Pct, 13);
  assert.equal(quiet.reference.overallReach3Pct, 41);
  assert.equal(quiet.reference.horizonDays, 5);

  const mid = computeMovement(rowsFrom(20, { base: 1000, range: 20 })); // ATR 約2.0%
  assert.ok(mid.bucket >= 2 && mid.bucket <= 5, `bucket ${mid.bucket}`);
  assert.equal(mid.lowMovement, false);

  const wild = computeMovement(rowsFrom(20, { base: 1000, range: 90 })); // ATR 約9%
  assert.equal(wild.bucket, 10);
  assert.equal(wild.lowMovement, false);

  assert.equal(computeMovement(rowsFrom(10)), null);
});

// ---- /api/holdings(実際のSQLite) ---------------------------------------------

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* Node 22.5未満: スキップ */
}
const skip = DatabaseSync ? false : "node:sqlite が使えない環境(Node 22.5未満)";

async function setup({ failPriceQuery = false } = {}) {
  const { default: worker } = await import("../worker/src/index.js");
  const sqlite = new DatabaseSync(":memory:");
  for (const f of ["0001_init.sql", "0003_add_trades_canceled_at.sql", "0004_jquants_paid_data_foundation.sql"]) {
    if (f === "0003_add_trades_canceled_at.sql") sqlite.exec("ALTER TABLE ai_evaluations ADD COLUMN risk TEXT; ALTER TABLE ai_evaluations ADD COLUMN expected_holding_days INTEGER;");
    sqlite.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));
  }
  const DB = {
    prepare(sql) {
      if (failPriceQuery && sql.includes("SELECT date, high, low, close")) throw new Error("D1 down");
      let params = [];
      const st = {
        bind(...a) { params = a; return st; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async run() { const r = sqlite.prepare(sql).run(...params); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }; },
      };
      return st;
    },
  };
  const kv = new Map([["stocks", [{ code: "7203", name: "トヨタ自動車", price: 3000, dataAsOf: "2026-11-27" }, { code: "6327", name: "北川精機", price: 1500, dataAsOf: "2026-11-27" }, { code: "9999", name: "価格なし", price: 800, dataAsOf: "2026-11-27" }]]]);
  const env = { DB, STOCK_KV: { async get(k) { return kv.has(k) ? JSON.stringify(kv.get(k)) : null; } } };
  const call = async (method, path, body) => {
    const res = await worker.fetch(new Request("https://x.test" + path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }), env);
    return { status: res.status, body: await res.json() };
  };
  return { sqlite, call };
}

function insertPrices(sqlite, code, n, { base, range }) {
  const ins = sqlite.prepare("INSERT INTO stock_prices (code, date, open, high, low, close, volume, data_source, fetched_at) VALUES (?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < n; i++) {
    const day = String(i + 1).padStart(2, "0");
    ins.run(code, `2026-10-${day}`, base, base + range / 2, base - range / 2, base, 1000, "jquants", "t");
  }
}

const buy = (code) => ({ code, transactionType: "buy", quantity: 10, price: 1000, transactionDate: "2026-10-05" });

test("/api/holdings: 各銘柄に動く量(movement)が付き、既存の項目は変わらない", { skip }, async () => {
  const { sqlite, call } = await setup();
  insertPrices(sqlite, "7203", 30, { base: 3000, range: 30 }); // ATR 約1.0% → 区分1
  insertPrices(sqlite, "6327", 30, { base: 1500, range: 60 }); // ATR 約4.0% → 区分9前後
  await call("POST", "/api/trades", buy("7203"));
  await call("POST", "/api/trades", buy("6327"));
  await call("POST", "/api/trades", buy("9999")); // 株価行が無い銘柄

  const res = await call("GET", "/api/holdings");
  assert.equal(res.status, 200);
  const by = Object.fromEntries(res.body.map((h) => [h.code, h]));
  assert.equal(by["7203"].movement.bucket, 1);
  assert.equal(by["7203"].movement.lowMovement, true);
  assert.ok(by["7203"].movement.atrPct > 0.9 && by["7203"].movement.atrPct < 1.1, `atr ${by["7203"].movement.atrPct}`);
  assert.equal(by["7203"].movement.asOf, "2026-10-30");
  assert.ok(by["6327"].movement.bucket >= 8);
  assert.equal(by["6327"].movement.lowMovement, false);
  assert.equal(by["9999"].movement, null); // 計算できない銘柄は null
  // 既存の項目はそのまま(数量・平均取得単価・現在価格・AI評価の項目)
  for (const k of ["code", "name", "quantity", "avgCost", "currentPrice", "priceAsOf", "unrealizedPnl", "unrealizedPnlPct", "latestEvaluation", "previousEvaluation", "purchaseEvaluation", "lastBuyDate"]) {
    assert.ok(k in by["7203"], k);
  }
  assert.equal(by["7203"].quantity, 10);
  assert.equal(by["7203"].currentPrice, 3000);
});

test("/api/holdings: 高値・安値が空の古い行しか無い銘柄は movement=null(従来どおり表示できる)", { skip }, async () => {
  const { sqlite, call } = await setup();
  sqlite.exec(`INSERT INTO stock_prices (code, date, close, data_source, fetched_at) VALUES ${Array.from({ length: 20 }, (_, i) => `('7203','2026-10-${String(i + 1).padStart(2, "0")}',3000,'jquants','t')`).join(",")}`);
  await call("POST", "/api/trades", buy("7203"));
  const res = await call("GET", "/api/holdings");
  assert.equal(res.status, 200);
  assert.equal(res.body[0].movement, null);
  assert.equal(res.body[0].quantity, 10);
});

test("/api/holdings: 動く量の取得で D1 が失敗しても、保有銘柄の一覧は返る(movement=null)", { skip }, async () => {
  const { call } = await setup({ failPriceQuery: true });
  await call("POST", "/api/trades", buy("7203"));
  const res = await call("GET", "/api/holdings");
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].movement, null);
});

// ---- 画面 ---------------------------------------------------------------------

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");

function extractFunction(src, name) {
  let start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} が見つかりません`);
  if (src.slice(start - 6, start) === "async ") start -= 6; // async function も丸ごと取り出す
  const end = src.indexOf("\n}\n", start);
  return src.slice(start, end + 3);
}

test("画面: 保有銘柄画面(detailed)にだけ動く量を出し、AI評価の判定(judgeHoldingAttention)は変えない", () => {
  assert.match(app, /\$\{detailed \? renderMovementBlock\(h\.movement\) : ""\}/);
  const judge = extractFunction(app, "judgeHoldingAttention");
  assert.ok(!/movement/.test(judge), "今どうすべきかの判定に、動く量を使っていません");
  assert.match(css, /\.holding-movement\b/);
  assert.match(css, /\.movement-meter\b/);
  assert.match(css, /\.badge-muted\b/);
  new vm.Script(app); // 構文エラーが無い
});

test("画面: renderMovementBlock は movement が無いと何も出さず、区分1だけ「動きが小さい」を出す", () => {
  const ctx = vm.createContext({});
  vm.runInContext(`${extractFunction(app, "esc")}\n${extractFunction(app, "renderMovementBlock")}`, ctx);
  assert.equal(ctx.renderMovementBlock(null), "");
  assert.equal(ctx.renderMovementBlock({ atrPct: null }), "");

  const quiet = computeMovement(rowsFrom(20, { base: 1000, range: 8 }));
  const htmlQuiet = ctx.renderMovementBlock(quiet);
  assert.match(htmlQuiet, /動きが小さい/);
  assert.match(htmlQuiet, /ATR 0\.8%/);
  assert.match(htmlQuiet, /5日以内に\+3%まで上がった割合 13%\(全体 41%\)/);
  assert.match(htmlQuiet, /売買の判断ではありません/);
  assert.equal((htmlQuiet.match(/<i class="on">/g) ?? []).length, 1);
  assert.equal((htmlQuiet.match(/<i class="/g) ?? []).length, 10);

  const mid = computeMovement(rowsFrom(20, { base: 1000, range: 20 }));
  const htmlMid = ctx.renderMovementBlock(mid);
  assert.ok(!/動きが小さい/.test(htmlMid));
  assert.ok(!/売買の判断ではありません/.test(htmlMid));
});

// ---- 候補(ランキング)カード用: /api/movement ---------------------------------

test("/api/movement: 指定した銘柄の動く量を返し、計算できない銘柄・不正なコードは扱いを分ける", { skip }, async () => {
  const { sqlite, call } = await setup();
  insertPrices(sqlite, "7203", 30, { base: 3000, range: 30 }); // 区分1
  insertPrices(sqlite, "6327", 30, { base: 1500, range: 150 }); // 区分10
  const res = await call("GET", "/api/movement?codes=7203,6327,9999,7203,%20,ab,<script>,12345678");
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ["6327", "7203", "9999"]); // 重複・不正な形式は除かれる
  assert.equal(res.body["7203"].bucket, 1);
  assert.equal(res.body["7203"].lowMovement, true);
  assert.equal(res.body["6327"].bucket, 10);
  assert.equal(res.body["9999"], null); // 株価が無い銘柄は null
});

test("/api/movement: codes が無い・空なら {}、25銘柄までに制限する", { skip }, async () => {
  const { call } = await setup();
  assert.deepEqual((await call("GET", "/api/movement")).body, {});
  assert.deepEqual((await call("GET", "/api/movement?codes=")).body, {});
  const many = Array.from({ length: 40 }, (_, i) => String(1000 + i)).join(",");
  const res = await call("GET", `/api/movement?codes=${many}`);
  assert.equal(Object.keys(res.body).length, 25);
});

test("/api/movement: D1の読み取りが失敗しても 200 で、動く量が null になるだけ", { skip }, async () => {
  const { call } = await setup({ failPriceQuery: true });
  const res = await call("GET", "/api/movement?codes=7203,6327");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { 7203: null, 6327: null });
});

// ---- 候補カードの画面 -----------------------------------------------------------

test("画面: 候補カードに動く量の枠があり、ホームとランキングの両方で後から差し込む", () => {
  const card = extractFunction(app, "renderRankingCard");
  assert.match(card, /data-movement-code="\$\{item\.code\}"/);
  assert.match(app, /rankingPreviewEl\.innerHTML = displayRanking\.length[\s\S]*?attachMovementToCards\(rankingPreviewEl\);/);
  assert.match(app, /attachMovementToCards\(el\);\s*\} catch \(err\) \{\s*el\.innerHTML = `<div class="no-data">現在データを取得できませんでした/);
  assert.match(css, /\.rank-movement:empty\s*\{\s*display:\s*none/);
  // ランキングの並び順・点数・買う補助には動く量を使わない
  assert.ok(!/movement/.test(extractFunction(app, "sortRankingForDisplay")));
  const placeholder = '<div class="rank-movement" data-movement-code="${item.code}"></div>';
  assert.ok(card.includes(placeholder));
  assert.ok(!/movement/.test(card.replace(placeholder, "")), "買う補助(buyAssistSources)などに動く量を渡していません");
});

test("画面: 候補カードでは区分1に買う前の注意、区分10に「平均の超過はマイナス」の注記を出す", () => {
  const ctx = vm.createContext({});
  vm.runInContext(`${extractFunction(app, "esc")}\n${extractFunction(app, "renderMovementBlock")}`, ctx);
  const quiet = computeMovement(rowsFrom(20, { base: 1000, range: 8 }));
  const wild = computeMovement(rowsFrom(20, { base: 1000, range: 90 }));
  const mid = computeMovement(rowsFrom(20, { base: 1000, range: 20 }));

  assert.match(ctx.renderMovementBlock(quiet, { context: "candidate" }), /買う前の参考で、売買の判断ではありません/);
  assert.match(ctx.renderMovementBlock(quiet, { context: "holding" }), /資金を他に回すかの参考/);
  for (const context of ["candidate", "holding"]) {
    const html = ctx.renderMovementBlock(wild, { context });
    assert.match(html, /最も動く10%の区分/);
    assert.match(html, /平均の超過リターンはマイナス/);
    assert.ok(!/動きが小さい/.test(html));
    assert.ok(!/最も動く10%の区分/.test(ctx.renderMovementBlock(mid, { context })));
  }
});

test("画面: attachMovementToCards は空の枠に差し込み、取得失敗でも例外を出さず何も書かない", async () => {
  const slots = () => ["7203", "6327", "9999"].map((code) => ({ dataset: { movementCode: code }, innerHTML: "" }));
  const quiet = computeMovement(rowsFrom(20, { base: 1000, range: 8 }));
  const requested = [];
  const make = (fetchJson) => {
    const ctx = vm.createContext({ fetchJson });
    vm.runInContext(
      `${extractFunction(app, "esc")}\n${extractFunction(app, "renderMovementBlock")}\n${extractFunction(app, "attachMovementToCards")}`,
      ctx
    );
    return ctx;
  };

  const ok = make(async (path) => {
    requested.push(path);
    return { 7203: quiet, 6327: null }; // 9999 は応答に無い
  });
  const s1 = slots();
  await ok.attachMovementToCards({ querySelectorAll: () => s1 });
  assert.deepEqual(requested, ["/api/movement?codes=7203,6327,9999"]);
  assert.match(s1[0].innerHTML, /動きが小さい/);
  assert.equal(s1[1].innerHTML, "");
  assert.equal(s1[2].innerHTML, "");

  const ng = make(async () => {
    throw new Error("network");
  });
  const s2 = slots();
  await ng.attachMovementToCards({ querySelectorAll: () => s2 });
  assert.ok(s2.every((el) => el.innerHTML === ""));

  const none = make(async () => assert.fail("枠が無いのにAPIを呼んでいます"));
  await none.attachMovementToCards({ querySelectorAll: () => [] });
});
