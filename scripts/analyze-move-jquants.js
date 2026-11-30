#!/usr/bin/env node
// 「動く量の見込み(ATR%)」の区分表(J-Quantsから日足だけを5年分取得。D1・KV・Geminiには触れない)。
//   取得: 取引カレンダー / 日足(1営業日1リクエスト、調整済みの始値・高値・安値・終値と売買代金)
//   計算: src/moveStudy.js
//   出力: data/move-study.txt(読む用) / data/move-study.json(全数値)
//
// 環境変数:
//   JQUANTS_API_KEY (必須)
//   FROM / TO        取得期間(既定: 今日の5年前の2日後 〜 今日)
//   EXPLORE_END      探索期間の最終日(既定 2024-06-30)
//   HOLDS            保有営業日(既定 3,5,10)
//   MIN_VA / COST_PCT / MIN_INTERVAL_MS  earnings系と同じ
//   USE_CACHE=1      data/cache-move に保存済みの日足があれば再取得せず計算だけやり直す
import fs from 'node:fs';
import path from 'node:path';
import { toIsoDate, toShortCode } from '../src/earningsStudy.js';
import { formatMoveReport, runMoveStudy } from '../src/moveStudy.js';

const BASE = process.env.JQUANTS_BASE || 'https://api.jquants.com/v2';
const API_KEY = process.env.JQUANTS_API_KEY;
if (!API_KEY) {
  console.error('JQUANTS_API_KEY が未設定です');
  process.exit(1);
}
const MIN_INTERVAL_MS = Number(process.env.MIN_INTERVAL_MS || 1250);
const MAX_RETRY = 6;
const OUT_DIR = process.env.OUT_DIR || 'data';
const CACHE_DIR = path.join(OUT_DIR, 'cache-move');
const USE_CACHE = ['1', 'true'].includes(String(process.env.USE_CACHE || '').toLowerCase());
const FIELDS = ['open', 'high', 'low', 'close', 'va'];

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
    for (const r of j.data ?? []) rows.push(r);
    pk = j.pagination_key;
  } while (pk);
  return rows;
}

const today = new Date();
const iso = (d) => d.toISOString().slice(0, 10);
let FROM = process.env.FROM || iso(new Date(Date.UTC(today.getUTCFullYear() - 5, today.getUTCMonth(), today.getUTCDate() + 2)));
const TO = process.env.TO || iso(today);
const elapsed = (t0) => ((Date.now() - t0) / 60000).toFixed(1);
const numOrNaN = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

async function fetchCalendar() {
  const get = () => jqAll('/markets/calendar', { from: FROM, to: TO });
  let cal;
  try {
    cal = await get();
  } catch (e) {
    const m = e.status === 400 && /(\d{4}-\d{2}-\d{2})/.exec(e.body || '');
    if (!m || m[1] <= FROM) throw e;
    console.log(`開始日 ${FROM} は契約範囲外のため ${m[1]} に合わせます`);
    FROM = m[1];
    cal = await get();
  }
  const days = cal
    .filter((r) => ['1', '2', ''].includes(String(r.HolDiv ?? '')))
    .map((r) => toIsoDate(r.Date))
    .filter((d) => d >= FROM && d <= TO)
    .sort();
  if (!days.length) throw new Error('営業日が取得できませんでした');
  return days;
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
        const st = { code };
        for (const f of FIELDS) st[f] = new Float32Array(Tc).fill(NaN);
        stocks.push(st);
      }
      const st = stocks[s];
      st.open[di] = numOrNaN(r.AdjO ?? r.O);
      st.high[di] = numOrNaN(r.AdjH ?? r.H);
      st.low[di] = numOrNaN(r.AdjL ?? r.L);
      st.close[di] = numOrNaN(r.AdjC ?? r.C);
      st.va[di] = numOrNaN(r.Va);
    }
    if ((c + 1) % 50 === 0 || c + 1 === Tc) {
      const done = c + 1;
      const perMin = done / Math.max(0.01, (Date.now() - t0) / 60000);
      console.log(`  日足 ${done}/${Tc} 銘柄${stocks.length} 経過${elapsed(t0)}分 残り約${((Tc - done) / perMin).toFixed(0)}分`);
    }
  }
  const T = days.length;
  for (const st of stocks) for (const f of FIELDS) st[f] = st[f].subarray(0, T);
  console.log(`日足 完了: ${T}営業日・${stocks.length}銘柄 (リクエスト${stats.requests}回・再試行${stats.retries}回)`);
  return { days, stocks };
}

function saveCache({ days, stocks }) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const T = days.length;
  const S = stocks.length;
  for (const f of FIELDS) {
    const buf = new Float32Array(S * T);
    stocks.forEach((st, s) => buf.set(st[f], s * T));
    fs.writeFileSync(path.join(CACHE_DIR, `${f}.f32`), Buffer.from(buf.buffer));
  }
  fs.writeFileSync(path.join(CACHE_DIR, 'meta.json'), JSON.stringify({ version: 1, days, codes: stocks.map((x) => x.code), savedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(CACHE_DIR, '.fetched'), new Date().toISOString());
}

function loadCache() {
  const metaPath = path.join(CACHE_DIR, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  if (meta.version !== 1) return null;
  const T = meta.days.length;
  const S = meta.codes.length;
  const bufs = {};
  for (const f of FIELDS) {
    const b = fs.readFileSync(path.join(CACHE_DIR, `${f}.f32`));
    if (b.length !== S * T * 4) return null;
    bufs[f] = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  }
  const stocks = meta.codes.map((code, s) => {
    const st = { code };
    for (const f of FIELDS) st[f] = bufs[f].subarray(s * T, (s + 1) * T);
    return st;
  });
  return { days: meta.days, stocks };
}

async function main() {
  const t0 = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let data = USE_CACHE ? loadCache() : null;
  if (data) {
    console.log(`保存済みデータを使います: ${data.days[0]} 〜 ${data.days[data.days.length - 1]} / ${data.days.length}営業日・${data.stocks.length}銘柄 (取得は行いません。FROM/TOは無視)`);
  } else {
    if (USE_CACHE) console.log('保存済みデータが見つからないため、通常どおり取得します');
    const candidate = await fetchCalendar();
    console.log(`営業日候補 ${candidate.length}日 (${candidate[0]} 〜 ${candidate[candidate.length - 1]})`);
    data = await fetchBars(candidate, t0);
    saveCache(data);
    console.log(`取得データを ${CACHE_DIR} に保存しました`);
  }
  const options = { exploreEnd: process.env.EXPLORE_END || '2024-06-30' };
  if (process.env.HOLDS) options.holds = process.env.HOLDS.split(',').map(Number).filter((n) => n > 0);
  if (process.env.MIN_VA) options.minVa = Number(process.env.MIN_VA);
  if (process.env.COST_PCT) options.costPct = Number(process.env.COST_PCT);
  console.log(`区分表の計算を開始(経過${elapsed(t0)}分)`);
  const result = runMoveStudy(data, options);
  const report = formatMoveReport(result);
  fs.writeFileSync(path.join(OUT_DIR, 'move-study.json'), JSON.stringify(result));
  fs.writeFileSync(path.join(OUT_DIR, 'move-study.txt'), report);
  console.log('');
  console.log(report);
  console.log('');
  console.log(`J-Quants リクエスト${stats.requests}回・再試行${stats.retries}回・失敗${stats.failures}回 / 所要${elapsed(t0)}分`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
