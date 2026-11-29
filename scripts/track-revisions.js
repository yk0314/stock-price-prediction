#!/usr/bin/env node
// 上方修正の追跡検証(紙の売買)。毎営業日の夜に実行する。売買は行わない。
//   1) その日に開示された会社予想(営業利益)の上方修正を記録する
//   2) 翌営業日の始値で買い、3・5・10営業日後の始値で売ったとして成績を確定させる
//   3) 集計(report.txt)・次の営業日の候補(today.txt)・全件(candidates.csv)を出力する
// J-Quants だけにアクセスし、D1・KV・Gemini・既存のpipelineには一切触れない。
//
// 環境変数:
//   JQUANTS_API_KEY (必須)
//   START_DATE        追跡の開始日(既定 2026-11-30)。保存済みの状態があればそちらを優先
//   STATE_DIR         状態と出力の置き場所(既定 data/tracker)
//   HOLDS             保有営業日(既定 3,5,10)
//   MIN_VA / COST_PCT 流動性の下限(円) / 往復コスト%
//   MIN_INTERVAL_MS   リクエスト間隔ms(既定 1250)
//   TODAY             処理する最終日(既定: 日本時間の今日)
//   JQUANTS_BASE      テスト用にAPIの場所を差し替える
import fs from 'node:fs';
import path from 'node:path';
import { toShortCode } from '../src/earningsStudy.js';
import {
  advance,
  candidatesCsv,
  formatTodayList,
  formatTrackingReport,
  newState,
  summarizeTracking,
  TRACKER_DEFAULTS,
} from '../src/revisionTracker.js';

const BASE = process.env.JQUANTS_BASE || 'https://api.jquants.com/v2';
const API_KEY = process.env.JQUANTS_API_KEY;
if (!API_KEY) {
  console.error('JQUANTS_API_KEY が未設定です');
  process.exit(1);
}
const MIN_INTERVAL_MS = Number(process.env.MIN_INTERVAL_MS || 1250);
const MAX_RETRY = 6;
const STATE_DIR = process.env.STATE_DIR || 'data/tracker';
const STATE_PATH = path.join(STATE_DIR, 'state.json');
const START_DATE = process.env.START_DATE || '2026-11-30';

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

const provider = {
  async calendar(from, to) {
    let cal;
    try {
      cal = await jqAll('/markets/calendar', { from, to });
    } catch (e) {
      // 契約の範囲外(例:「2025-01-06 から」)なら、範囲の始まりに合わせて1回だけやり直す
      const m = e.status === 400 && /(\d{4}-\d{2}-\d{2})/.exec(e.body || '');
      if (!m || m[1] <= from) throw e;
      console.log(`開始日 ${from} は契約範囲外のため ${m[1]} に合わせます`);
      from = m[1];
      cal = await jqAll('/markets/calendar', { from, to });
    }
    return cal
      .filter((r) => ['1', '2', ''].includes(String(r.HolDiv ?? '')))
      .map((r) => String(r.Date).slice(0, 10))
      .filter((d) => d >= from && d <= to)
      .sort();
  },
  async fins(date) {
    const rows = await jqAll('/fins/summary', { date });
    return rows.map((r) => ({
      Code: r.Code,
      DiscDate: r.DiscDate,
      DiscTime: r.DiscTime,
      DocType: r.DocType,
      CurPerType: r.CurPerType,
      CurPerEn: r.CurPerEn,
      CurFYEn: r.CurFYEn,
      NxtFYEn: r.NxtFYEn,
      FOP: r.FOP,
      NxFOP: r.NxFOP,
    }));
  },
  async bars(date) {
    const rows = await jqAll('/equities/bars/daily', { date });
    return rows.map((r) => ({
      Code: r.Code,
      AdjO: r.AdjO,
      O: r.O,
      H: r.H,
      L: r.L,
      C: r.C,
      UL: r.UL,
      LL: r.LL,
      Va: r.Va,
      AdjFactor: r.AdjFactor,
    }));
  },
};

function jstToday() {
  if (process.env.TODAY) return process.env.TODAY;
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function loadState() {
  if (fs.existsSync(STATE_PATH)) {
    try {
      const s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      if (s && s.version === 1) {
        console.log(`保存済みの状態を読み込みました: 開始${s.startDate} / 処理済み${s.processedThrough ?? '-'} / 候補${s.candidates.length}件`);
        return s;
      }
    } catch (e) {
      console.log(`状態ファイルを読めませんでした(${e.message})。新しく始めます`);
    }
  } else {
    console.log('保存済みの状態がありません。新しく始めます(開始日から過去の財務を読み直すため、初回は数分かかります)');
  }
  return newState(START_DATE);
}

function saveState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_PATH);
}

async function loadNames() {
  try {
    const rows = await jqAll('/equities/master');
    const m = new Map();
    for (const r of rows) m.set(toShortCode(r.Code), r.CoName ?? r.CoNameEn ?? '');
    return m;
  } catch (e) {
    console.log(`銘柄名を取得できませんでした(${e.message})。コードだけで出力します`);
    return new Map();
  }
}

async function main() {
  const t0 = Date.now();
  const cfg = {};
  if (process.env.HOLDS) cfg.holds = process.env.HOLDS.split(',').map(Number).filter((n) => n > 0);
  if (process.env.MIN_VA) cfg.minVa = Number(process.env.MIN_VA);
  if (process.env.COST_PCT) cfg.costPct = Number(process.env.COST_PCT);
  const o = { ...TRACKER_DEFAULTS, ...cfg };
  const today = jstToday();
  const state = loadState();
  if (!o.holds.length) throw new Error('HOLDS が不正です');

  let result;
  try {
    result = await advance({
      state,
      provider,
      today,
      cfg: o,
      log: (m) => console.log(m),
      save: (s) => {
        saveState(s);
        console.log(`  途中保存: 処理済み${s.processedThrough} 経過${((Date.now() - t0) / 60000).toFixed(1)}分`);
      },
    });
  } finally {
    saveState(state); // 途中で失敗しても、ここまでの分は残す
  }
  console.log(
    `処理: ${result.processed}営業日${result.stoppedAt ? ` / ${result.stoppedAt} の日足がまだ無いため、そこで停止(次回やり直し)` : ''} / 処理済み ${state.processedThrough} / 候補 ${state.candidates.length}件`,
  );

  const names = await loadNames();
  const summary = summarizeTracking(state, o);
  const report = formatTrackingReport(state, summary);
  const todayList = formatTodayList(state, names, o);
  fs.writeFileSync(path.join(STATE_DIR, 'report.txt'), report);
  fs.writeFileSync(path.join(STATE_DIR, 'today.txt'), todayList);
  fs.writeFileSync(path.join(STATE_DIR, 'candidates.csv'), '\uFEFF' + candidatesCsv(state, names, o.holds));
  console.log('');
  console.log(todayList);
  console.log('');
  console.log(report);
  console.log('');
  console.log(
    `J-Quants リクエスト${stats.requests}回・再試行${stats.retries}回・失敗${stats.failures}回 / 所要${((Date.now() - t0) / 60000).toFixed(1)}分`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
