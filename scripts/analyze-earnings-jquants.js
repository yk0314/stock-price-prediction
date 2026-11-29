#!/usr/bin/env node
// 決算データの検証(J-Quantsから直接取得。D1・KV・Geminiには一切触れない)。
//   取得: 取引カレンダー / 日足(1営業日1リクエスト) / 財務(fins/summary、開示日ごとに1リクエスト)
//   計算: src/earningsStudy.js(決算またぎ・決算後の動き・業績の物差し) / src/revisionStudy.js(上方修正の現実性チェック)
//         src/revisionRuleCheck.js(上方修正ルールを固定して年別の安定性を見る)
//   出力: data/*.txt(読む用) / data/*.json(全数値) / data/earnings-events.json(決算イベント)
//
// 環境変数:
//   JQUANTS_API_KEY (必須)
//   STUDY                revision(既定。上方修正の現実性チェック) / rule(上方修正ルールの年別安定性) / earnings / all
//   FROM / TO            取得期間(既定: 今日の5年前の2日後 〜 今日)
//   EXPLORE_END          探索期間の最終日(既定 2024-06-30。これより後が確認期間)
//   COST_PCT             往復コスト%(既定 0.3)
//   MIN_VA               買う日より前20営業日の平均売買代金(円)の下限(既定 50000000)
//   HOLDS                保有営業日(既定 earnings: 1,3,5,10,20 / revision: 1,3,5,10 / rule: 3,5,10)
//   MIN_INTERVAL_MS      リクエスト間隔ms(既定 1250 = 毎分約48回)
//   USE_CACHE=1          data/cache に保存済みのデータがあれば再取得せず計算だけやり直す(期間は保存時のまま)
//                        旧形式(ストップ高フラグなし)の保存データは、財務はそのまま使い、日足だけ取り直す
import fs from 'node:fs';
import path from 'node:path';
import { buildEvents, formatReport, runStudy, toIsoDate, toShortCode } from '../src/earningsStudy.js';
import { FLAG, formatRevisionReport, runRevisionStudy } from '../src/revisionStudy.js';
import { formatRuleReport, runRuleCheck } from '../src/revisionRuleCheck.js';

const BASE = process.env.JQUANTS_BASE || 'https://api.jquants.com/v2';
const API_KEY = process.env.JQUANTS_API_KEY;
if (!API_KEY) {
  console.error('JQUANTS_API_KEY が未設定です');
  process.exit(1);
}
const MIN_INTERVAL_MS = Number(process.env.MIN_INTERVAL_MS || 1250);
const MAX_RETRY = 6;
const OUT_DIR = process.env.OUT_DIR || 'data';
const CACHE_DIR = path.join(OUT_DIR, 'cache');
const USE_CACHE = ['1', 'true'].includes(String(process.env.USE_CACHE || '').toLowerCase());
const STUDY = String(process.env.STUDY || 'revision').toLowerCase();
const CACHE_VERSION = 2;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = { requests: 0, retries: 0, failures: 0 };
let lastReq = 0;

async function jq(pathname, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const url = `${BASE}${pathname}${qs ? `?${qs}` : ''}`;
  for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
    const wait = lastReq + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastReq = Date.now();
    stats.requests++;
    let res;
    try {
      res = await fetch(url, { headers: { 'x-api-key': API_KEY } });
    } catch (e) {
      stats.retries++;
      if (attempt === MAX_RETRY) throw e;
      await sleep(Math.min(60000, 2000 * 2 ** attempt));
      continue;
    }
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) {
      stats.retries++;
      const ra = Number(res.headers.get('retry-after'));
      await sleep(ra > 0 ? ra * 1000 : Math.min(60000, 2000 * 2 ** attempt));
      continue;
    }
    stats.failures++;
    const body = await res.text().catch(() => '');
    const err = new Error(`J-Quants ${res.status} ${pathname}?${qs}: ${body.slice(0, 300)}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  stats.failures++;
  throw new Error(`リトライ上限 ${pathname}?${qs}`);
}

async function jqAll(pathname, params = {}) {
  const rows = [];
  let pk;
  do {
    const j = await jq(pathname, pk ? { ...params, pagination_key: pk } : params);
    const data = j.data ?? [];
    for (const r of data) rows.push(r);
    pk = j.pagination_key;
  } while (pk);
  return rows;
}

const today = new Date();
const iso = (d) => d.toISOString().slice(0, 10);
function defaultFrom() {
  const d = new Date(Date.UTC(today.getUTCFullYear() - 5, today.getUTCMonth(), today.getUTCDate() + 2));
  return iso(d);
}
let FROM = process.env.FROM || defaultFrom();
const TO = process.env.TO || iso(today);
const EXPLORE_END = process.env.EXPLORE_END || '2024-06-30';
const holdsFor = (def) =>
  (process.env.HOLDS || def).split(',').map(Number).filter((n) => n > 0);

const elapsed = (t0) => ((Date.now() - t0) / 60000).toFixed(1);

// ---------------------------------------------------------------- 取得データの保存
function saveCache({ days, stocks, finRows }) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const T = days.length;
  const S = stocks.length;
  const open = new Float64Array(S * T);
  const va = new Float32Array(S * T);
  const flags = new Uint8Array(S * T);
  stocks.forEach((st, s) => {
    open.set(st.open, s * T);
    va.set(st.va, s * T);
    flags.set(st.flags, s * T);
  });
  fs.writeFileSync(path.join(CACHE_DIR, 'open.f64'), Buffer.from(open.buffer));
  fs.writeFileSync(path.join(CACHE_DIR, 'va.f32'), Buffer.from(va.buffer));
  fs.writeFileSync(path.join(CACHE_DIR, 'flags.u8'), Buffer.from(flags.buffer));
  fs.writeFileSync(path.join(CACHE_DIR, 'fins.json'), JSON.stringify(finRows));
  fs.writeFileSync(
    path.join(CACHE_DIR, 'meta.json'),
    JSON.stringify({ version: CACHE_VERSION, from: days[0], to: days[T - 1], days, codes: stocks.map((x) => x.code), savedAt: new Date().toISOString() }),
  );
  fs.writeFileSync(path.join(CACHE_DIR, '.fetched'), new Date().toISOString());
}

function loadCache() {
  const metaPath = path.join(CACHE_DIR, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const finPath = path.join(CACHE_DIR, 'fins.json');
  if (!fs.existsSync(finPath)) return null;
  const finRows = JSON.parse(fs.readFileSync(finPath, 'utf8'));
  if (meta.version === 1) return { version: 1, days: meta.days, finRows }; // ストップ高フラグなし: 日足だけ取り直す
  if (meta.version !== CACHE_VERSION) return null;
  const T = meta.days.length;
  const S = meta.codes.length;
  const ob = fs.readFileSync(path.join(CACHE_DIR, 'open.f64'));
  const vb = fs.readFileSync(path.join(CACHE_DIR, 'va.f32'));
  const fb = fs.readFileSync(path.join(CACHE_DIR, 'flags.u8'));
  if (ob.length !== S * T * 8 || vb.length !== S * T * 4 || fb.length !== S * T) return null;
  const open = new Float64Array(ob.buffer.slice(ob.byteOffset, ob.byteOffset + ob.length));
  const va = new Float32Array(vb.buffer.slice(vb.byteOffset, vb.byteOffset + vb.length));
  const flags = new Uint8Array(fb.buffer.slice(fb.byteOffset, fb.byteOffset + fb.length));
  const stocks = meta.codes.map((code, s) => ({
    code,
    open: open.subarray(s * T, (s + 1) * T),
    va: va.subarray(s * T, (s + 1) * T),
    flags: flags.subarray(s * T, (s + 1) * T),
  }));
  return { version: CACHE_VERSION, days: meta.days, stocks, finRows };
}

// ---------------------------------------------------------------- 取得
async function fetchCalendar() {
  const get = () => jqAll('/markets/calendar', { from: FROM, to: TO });
  let cal;
  try {
    cal = await get();
  } catch (e) {
    // 契約の範囲外(例:「2021-11-23 から」)なら、範囲の始まりに合わせて1回だけやり直す
    const m = e.status === 400 && /(\d{4}-\d{2}-\d{2})/.exec(e.body || '');
    if (!m || m[1] <= FROM) throw e;
    console.log(`開始日 ${FROM} は契約範囲外のため ${m[1]} に合わせます`);
    FROM = m[1];
    cal = await get();
  }
  const candidate = cal
    .filter((r) => {
      const hd = String(r.HolDiv ?? '');
      return hd === '1' || hd === '2' || hd === '';
    })
    .map((r) => toIsoDate(r.Date))
    .filter((d) => d >= FROM && d <= TO)
    .sort();
  if (!candidate.length) throw new Error('営業日が取得できませんでした');
  return candidate;
}

const numOrNaN = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

// 日足 → 始値(調整済み)・売買代金・ストップ高などのフラグ
function barFlags(r) {
  const O = numOrNaN(r.O);
  const H = numOrNaN(r.H);
  const L = numOrNaN(r.L);
  const C = numOrNaN(r.C);
  let f = 0;
  if (String(r.UL) === '1') f |= FLAG.UL;
  if (String(r.LL) === '1') f |= FLAG.LL;
  if (Number.isFinite(O) && Number.isFinite(H) && O === H) f |= FLAG.OPEN_AT_HIGH;
  if (Number.isFinite(O) && Number.isFinite(L) && O === L) f |= FLAG.OPEN_AT_LOW;
  if (Number.isFinite(O) && O === H && H === L && L === C) f |= FLAG.LOCKED;
  return f;
}

async function fetchBars(candidate, t0) {
  const Tc = candidate.length;
  const codeIdx = new Map();
  const stocks = [];
  const days = [];
  for (let c = 0; c < Tc; c++) {
    const date = candidate[c];
    const rows = await jqAll('/equities/bars/daily', { date });
    if (!rows.length) {
      console.log(`  ${date}: 日足なし(除外)`);
      continue;
    }
    const di = days.length;
    days.push(date);
    for (const r of rows) {
      const code = toShortCode(r.Code);
      let s = codeIdx.get(code);
      if (s === undefined) {
        s = stocks.length;
        codeIdx.set(code, s);
        stocks.push({
          code,
          open: new Float64Array(Tc).fill(NaN),
          va: new Float64Array(Tc).fill(NaN),
          flags: new Uint8Array(Tc),
        });
      }
      const o = numOrNaN(r.AdjO ?? r.O);
      stocks[s].open[di] = Number.isFinite(o) && o > 0 ? o : NaN;
      const va = numOrNaN(r.Va);
      stocks[s].va[di] = Number.isFinite(va) ? va : NaN;
      stocks[s].flags[di] = barFlags(r);
    }
    if ((c + 1) % 50 === 0 || c + 1 === Tc) {
      const done = c + 1;
      const perMin = done / Math.max(0.01, (Date.now() - t0) / 60000);
      console.log(`  日足 ${done}/${Tc} 銘柄${stocks.length} 経過${elapsed(t0)}分 残り約${((Tc - done) / perMin).toFixed(0)}分`);
    }
  }
  const T = days.length;
  for (const st of stocks) {
    st.open = st.open.subarray(0, T);
    st.va = st.va.subarray(0, T);
    st.flags = st.flags.subarray(0, T);
  }
  console.log(`日足 完了: ${T}営業日・${stocks.length}銘柄 (リクエスト${stats.requests}回・再試行${stats.retries}回)`);
  return { days, stocks };
}

async function fetchFins(candidate, t0) {
  const Tc = candidate.length;
  const finRows = [];
  const docTypes = new Map();
  for (let c = 0; c < Tc; c++) {
    const rows = await jqAll('/fins/summary', { date: candidate[c] });
    for (const r of rows) {
      docTypes.set(r.DocType, (docTypes.get(r.DocType) ?? 0) + 1);
      finRows.push({
        Code: r.Code,
        DiscDate: r.DiscDate,
        DiscTime: r.DiscTime,
        DocType: r.DocType,
        CurPerType: r.CurPerType,
        CurPerEn: r.CurPerEn,
        CurFYEn: r.CurFYEn,
        NxtFYEn: r.NxtFYEn,
        Sales: r.Sales,
        OP: r.OP,
        EPS: r.EPS,
        FOP: r.FOP,
        NxFOP: r.NxFOP,
      });
    }
    if ((c + 1) % 50 === 0 || c + 1 === Tc) {
      console.log(`  財務 ${c + 1}/${Tc} 行${finRows.length} 経過${elapsed(t0)}分`);
    }
  }
  console.log('書類種別(DocType)の件数:');
  for (const [k, v] of [...docTypes.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`);
  return finRows;
}

async function loadData(t0) {
  const cached = USE_CACHE ? loadCache() : null;
  if (cached && cached.version === CACHE_VERSION) {
    console.log(
      `保存済みデータを使います: ${cached.days[0]} 〜 ${cached.days[cached.days.length - 1]} / ${cached.days.length}営業日・${cached.stocks.length}銘柄・財務${cached.finRows.length}行 (取得は行いません。FROM/TOは無視)`,
    );
    return cached;
  }
  if (cached && cached.version === 1) {
    console.log(
      `旧形式の保存データです(ストップ高フラグなし)。財務${cached.finRows.length}行はそのまま使い、日足${cached.days.length}営業日だけ取り直します`,
    );
    const { days, stocks } = await fetchBars(cached.days, t0);
    const data = { days, stocks, finRows: cached.finRows };
    saveCache(data);
    console.log(`取得データを ${CACHE_DIR} に保存しました`);
    return data;
  }
  if (USE_CACHE) console.log('保存済みデータが見つからないため、通常どおり取得します');
  const candidate = await fetchCalendar();
  console.log(`営業日候補 ${candidate.length}日 (${candidate[0]} 〜 ${candidate[candidate.length - 1]})`);
  const { days, stocks } = await fetchBars(candidate, t0);
  const finRows = await fetchFins(candidate, t0);
  const data = { days, stocks, finRows };
  saveCache(data);
  console.log(`取得データを ${CACHE_DIR} に保存しました`);
  return data;
}

async function main() {
  const t0 = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!['revision', 'rule', 'earnings', 'all'].includes(STUDY)) {
    throw new Error(`STUDY は revision / rule / earnings / all のいずれかにしてください(指定: ${STUDY})`);
  }

  const { days, stocks, finRows } = await loadData(t0);

  const events = buildEvents(finRows);
  const nFS = events.filter((e) => e.cls === 'FS').length;
  const nREV = events.filter((e) => e.cls === 'REV').length;
  console.log(`決算イベント: 決算短信${nFS}件・予想修正${nREV}件`);
  if (!nFS) {
    throw new Error('決算短信が1件も見つかりません。DocType の一覧を見て、src/earningsStudy.js の classifyDocType を合わせてください');
  }
  fs.writeFileSync(path.join(OUT_DIR, 'earnings-events.json'), JSON.stringify(events));
  const dataset = { days, stocks, events };
  const common = { exploreEnd: EXPLORE_END };
  if (process.env.COST_PCT) common.costPct = Number(process.env.COST_PCT);
  if (process.env.MIN_VA) common.minVa = Number(process.env.MIN_VA);

  if (STUDY === 'earnings' || STUDY === 'all') {
    console.log(`決算データ検証を開始(経過${elapsed(t0)}分)`);
    const result = runStudy(dataset, { ...common, holds: holdsFor('1,3,5,10,20') });
    const report = formatReport(result);
    fs.writeFileSync(path.join(OUT_DIR, 'earnings-study.json'), JSON.stringify(result));
    fs.writeFileSync(path.join(OUT_DIR, 'earnings-study.txt'), report);
    console.log('');
    console.log(report);
    console.log('');
  }
  if (STUDY === 'revision' || STUDY === 'all') {
    console.log(`上方修正の現実性チェックを開始(経過${elapsed(t0)}分)`);
    const result = runRevisionStudy(dataset, { ...common, holds: holdsFor('1,3,5,10') });
    const report = formatRevisionReport(result);
    fs.writeFileSync(path.join(OUT_DIR, 'revision-study.json'), JSON.stringify(result));
    fs.writeFileSync(path.join(OUT_DIR, 'revision-study.txt'), report);
    console.log('');
    console.log(report);
    console.log('');
  }
  if (STUDY === 'rule' || STUDY === 'all') {
    console.log(`上方修正ルールの年別チェックを開始(経過${elapsed(t0)}分)`);
    const result = runRuleCheck(dataset, { ...common, holds: holdsFor('3,5,10') });
    const report = formatRuleReport(result);
    fs.writeFileSync(path.join(OUT_DIR, 'revision-rule.json'), JSON.stringify(result));
    fs.writeFileSync(path.join(OUT_DIR, 'revision-rule.txt'), report);
    console.log('');
    console.log(report);
    console.log('');
  }
  console.log(
    `J-Quants リクエスト${stats.requests}回・再試行${stats.retries}回・失敗${stats.failures}回 / 所要${elapsed(t0)}分`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
