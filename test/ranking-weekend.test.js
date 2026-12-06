import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ランキング日(日本時間17:00で切り替わる)が土曜・日曜にあたる間は、直前の金曜の実行の結果を返す。
// 平日は従来どおり、前回分へのフォールバックはしない。

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* Node 22.5未満: スキップ */
}
const skip = DatabaseSync ? false : "node:sqlite が使えない環境(Node 22.5未満)";

async function setup() {
  const { default: worker } = await import("../worker/src/index.js");
  const sqlite = new DatabaseSync(":memory:");
  for (const f of ["0001_init.sql", "0002_add_risk_and_holding_days.sql", "0003_add_trades_canceled_at.sql", "0004_jquants_paid_data_foundation.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));
  }
  const DB = {
    prepare(sql) {
      let params = [];
      const st = {
        bind(...a) { params = a; return st; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
      };
      return st;
    },
  };
  const env = { DB, STOCK_KV: { async get() { return null; } } };
  const ranking = async () => {
    const res = await worker.fetch(new Request("https://x.test/api/ranking?limit=50"), env);
    return { status: res.status, body: await res.json() };
  };
  return { sqlite, ranking };
}

// 1回の実行(generated_at)に、通常候補(pipeline)を数件と、保有銘柄(holding)を1件保存する
function addRun(sqlite, generatedAt, codes) {
  const ins = sqlite.prepare(
    "INSERT INTO ai_evaluations (code, evaluation_date, data_as_of_date, generated_at, score, rating, source) VALUES (?,?,?,?,?,?,?)"
  );
  const day = generatedAt.slice(0, 10);
  codes.forEach((code, i) => ins.run(code, day, day, generatedAt, 70 - i, "BUY", "pipeline"));
  ins.run("9999", day, day, generatedAt, 50, "HOLD", "holding");
}

// 現在時刻(UTC)を固定してランキングAPIを呼ぶ
async function at(isoUtc, fn) {
  mock.timers.enable({ apis: ["Date"], now: new Date(isoUtc) });
  try {
    return await fn();
  } finally {
    mock.timers.reset();
  }
}

// 2026-12-04(金)17:10 JST = 08:10 UTC の実行と、2026-12-07(月)17:10 JST の実行
const FRI_RUN = "2026-12-04T08:10:00.000Z";
const MON_RUN = "2026-12-07T08:10:00.000Z";
const codesOf = (body) => body.map((r) => r.code);

test("金曜の実行の結果は、金曜夜・土曜・日曜・月曜の17:00前まで見える", { skip }, async () => {
  const { sqlite, ranking } = await setup();
  addRun(sqlite, FRI_RUN, ["1111", "2222", "3333"]);
  const views = [
    ["金曜 19:00 JST", "2026-12-04T10:00:00Z"],
    ["土曜 12:00 JST", "2026-12-05T03:00:00Z"],
    ["土曜 18:00 JST(ランキング日が土曜に切り替わった後)", "2026-12-05T09:00:00Z"],
    ["日曜 12:00 JST", "2026-12-06T03:00:00Z"],
    ["日曜 23:59 JST", "2026-12-06T14:59:00Z"],
    ["月曜 09:00 JST", "2026-12-07T00:00:00Z"],
    ["月曜 16:59 JST", "2026-12-07T07:59:00Z"],
  ];
  for (const [label, t] of views) {
    const res = await at(t, ranking);
    assert.equal(res.status, 200, label);
    assert.deepEqual(codesOf(res.body), ["1111", "2222", "3333"], label);
    assert.ok(res.body.every((r) => r.generatedAt === FRI_RUN || String(r.generatedAt).startsWith("2026-12-04")), label);
  }
});

test("月曜17:00(JST)を過ぎたら、金曜の結果は消え、月曜の実行の結果に切り替わる", { skip }, async () => {
  const { sqlite, ranking } = await setup();
  addRun(sqlite, FRI_RUN, ["1111", "2222"]);
  const before = await at("2026-12-07T08:00:00Z", ranking); // 月曜 17:00 JST ちょうど、実行はまだ無い
  assert.deepEqual(before.body, []);
  addRun(sqlite, MON_RUN, ["4444", "5555"]);
  const after = await at("2026-12-07T09:00:00Z", ranking); // 月曜 18:00 JST
  assert.deepEqual(codesOf(after.body), ["4444", "5555"]);
  // 火曜の朝も、月曜の結果のまま
  const tue = await at("2026-12-07T23:00:00Z", ranking); // 火曜 08:00 JST
  assert.deepEqual(codesOf(tue.body), ["4444", "5555"]);
});

test("平日は前回分へのフォールバックをしない(水曜に火曜の実行が無ければ空)", { skip }, async () => {
  const { sqlite, ranking } = await setup();
  addRun(sqlite, FRI_RUN, ["1111"]);
  addRun(sqlite, MON_RUN, ["4444"]);
  // 火曜(12/8)の実行は無い。水曜 12:00 JST のランキング日は火曜 → 空
  const wed = await at("2026-12-09T03:00:00Z", ranking);
  assert.deepEqual(wed.body, []);
  // 火曜 18:00 JST も同じ(月曜の結果は出ない)
  const tue = await at("2026-12-08T09:00:00Z", ranking);
  assert.deepEqual(tue.body, []);
});

test("土日でも、金曜に実行が無ければ空(さらに前の週へはさかのぼらない)", { skip }, async () => {
  const { sqlite, ranking } = await setup();
  addRun(sqlite, "2026-12-03T08:10:00.000Z", ["1111"]); // 木曜の実行だけ
  const sat = await at("2026-12-05T03:00:00Z", ranking); // 土曜 12:00 JST
  assert.deepEqual(sat.body, []);
});

test("保有銘柄(source=holding)の追加分は、土日も通常候補に混ざらない", { skip }, async () => {
  const { sqlite, ranking } = await setup();
  addRun(sqlite, FRI_RUN, ["1111", "2222"]);
  const sun = await at("2026-12-06T03:00:00Z", ranking);
  assert.ok(!codesOf(sun.body).includes("9999"));
});
