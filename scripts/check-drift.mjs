#!/usr/bin/env node
// 手でずれやすい不一致を検出する。ずれていれば exit 1。
//   1. .specs/decisions の ADR 番号の重複（ファイル名の番号と見出しの番号）
//   2. バージョン表記の不一致
//      README.md / package.json / package-lock.json / src-tauri/tauri.conf.json /
//      src-tauri/Cargo.toml / src-tauri/Cargo.lock
//   3. Node のメジャー版の不一致（.nvmrc / package.json engines / CI の node-version）
//   4. ガード台帳（.specs/quality/guards.md）と実体のずれ
//      台帳の場所が実在するか、scripts/ と workflow の job が台帳に載っているか
//   5. 受け入れ基準（.specs/quality/acceptance-criteria.md）とテストのずれ
//      各項目の ID と状態、[x] の根拠のテストが実在するか、テスト名の AC ID が実在する項目を指すか
//   6. 組織課題台帳（.specs/org/issues.md）と PR テンプレートの欠け（AGENTS.md §11 / §12）
//      各項目の必須欄・ID の重複・状態・日付、PR テンプレートの「引き継ぎメモ」欄と 4 つの記入項目、「学び」欄
//      アイデア台帳（.specs/ideas/ideas.md）・育成台帳（.specs/org/growth.md）の必須欄、
//      技術ナレッジ（docs/knowledge/）の最終確認日と索引（AGENTS.md §14 / §15）
//   7. テストの無効化と CI・リリースの必須ステップの欠落
//   8. 実アプリの E2E のフォーカス奪取防止（G-027）と CDP 接続前待機（G-028）
//   9. 通知の統一ルール（ADR-036 §3）の AST 静的検査と縮小専用移行例外台帳
// 第 1 引数でリポジトリのルートを差し替えられる（テスト用）。

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { parseSync } from 'vite';
import { parse } from 'yaml';

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const errors = [];

// 1. ADR 番号
const dir = '.specs/decisions';
const seen = new Map();
const add = (num, where) => seen.set(num, [...(seen.get(num) ?? []), where]);
for (const f of readdirSync(join(root, dir)).filter((n) => /^\d+-.*\.md$/.test(n))) {
  add(`file ${f.match(/^(\d+)/)[1]}`, f);
  const h = read(`${dir}/${f}`).match(/^# ADR-(\d+)/);
  if (!h) errors.push(`${f}: 見出しが "# ADR-NNN" で始まっていない`);
  else if (h[1] !== f.match(/^(\d+)/)[1]) errors.push(`${f}: ファイル名の番号と見出し ADR-${h[1]} が違う`);
  else add(`heading ${h[1]}`, f);
}
for (const [k, v] of seen) if (v.length > 1) errors.push(`ADR 番号の重複 (${k}): ${v.join(', ')}`);

// 2. バージョン
const lock = JSON.parse(read('package-lock.json'));
const versions = {
  'README.md': read('README.md').match(/（v(\d+\.\d+\.\d+)）/)?.[1],
  'package.json': JSON.parse(read('package.json')).version,
  'package-lock.json': lock.version,
  'package-lock.json packages[""]': lock.packages?.['']?.version,
  'src-tauri/tauri.conf.json': JSON.parse(read('src-tauri/tauri.conf.json')).version,
  'src-tauri/Cargo.toml': read('src-tauri/Cargo.toml').match(/^version = "(\d+\.\d+\.\d+)"/m)?.[1],
  'src-tauri/Cargo.lock': read('src-tauri/Cargo.lock').match(/name = "quiet-md"\nversion = "(\d+\.\d+\.\d+)"/)?.[1],
};
for (const [f, v] of Object.entries(versions)) if (!v) errors.push(`${f}: バージョンを読み取れない`);
if (new Set(Object.values(versions)).size > 1) {
  errors.push('バージョンが一致しない:\n' + Object.entries(versions).map(([f, v]) => `    ${f}: ${v}`).join('\n'));
}

// 3. Node
const nvmrc = read('.nvmrc').trim().replace(/^v/, '').split('.')[0];
const engines = JSON.parse(read('package.json')).engines?.node;
if (engines !== `>=${nvmrc}` && !engines?.startsWith(`${nvmrc}.`) && engines !== nvmrc) {
  errors.push(`package.json engines.node (${engines}) が .nvmrc (${nvmrc}) と合わない`);
}
for (const wf of readdirSync(join(root, '.github/workflows'))) {
  for (const m of read(`.github/workflows/${wf}`).matchAll(/node-version:\s*(\S+)/g)) {
    if (m[1].split('.')[0] !== nvmrc) errors.push(`${wf}: node-version ${m[1]} が .nvmrc (${nvmrc}) と違う`);
  }
}

// 4. ガード台帳（.specs/quality/guards.md）と実体
//   - 各項目の必須キー・ID の重複・日付の形式
//   - 状態が「有効」の項目の「場所」が実在する（file / file::文字列 / workflow#job / npm run NAME）
//   - scripts/ の直下の全エントリと workflow の全 job が台帳に載っている（載せないものは「ガードではないもの」へ）
const LEDGER = '.specs/quality/guards.md';
const ledger = read(LEDGER);
const [guardPart, nonGuardRest = ''] = ledger.split(/^## ガードではないもの$/m);
const nonGuardPart = nonGuardRest.split(/^---$/m)[0];
const REQUIRED = ['種類', '状態', '場所', '防ぐもの', 'きっかけ', '意図', '決定論的', '最終棚卸し', '統合・削除候補'];
const tokensOf = (text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const listed = new Set(); // 台帳が言及する場所（トークンそのまま）
const guardIds = new Set();
const workflows = new Map();
for (const wf of readdirSync(join(root, '.github/workflows'))) {
  if (/\.ya?ml$/.test(wf)) workflows.set(wf, parse(read(`.github/workflows/${wf}`))?.jobs);
}
const workflowJobs = (wf) => Object.keys(workflows.get(wf) ?? {});
const npmScripts = JSON.parse(read('package.json')).scripts ?? {};
const exists = (rel) => existsSync(join(root, rel));
const parsedCache = new Map();
const parseFile = (file) => {
  if (parsedCache.has(file)) return parsedCache.get(file);
  const source = read(file);
  const parsed = { source, ...parseSync(file, source) };
  parsedCache.set(file, parsed);
  return parsed;
};
const testTitles = new Map();
// §7 の正当な例外（テストの無効化検出の許可リスト）。
const EXCEPTIONS_FILE = 'scripts/test-exceptions.json';
const exceptions = exists(EXCEPTIONS_FILE) ? JSON.parse(read(EXCEPTIONS_FILE)) : [];
const usedExceptions = new Set();
const excepted = (file, rule, target) => {
  const i = exceptions.findIndex((e) => e.file === file && e.rule === rule && e.target === target);
  if (i >= 0) usedExceptions.add(i);
  return i >= 0;
};

const TEST_APIS = ['it', 'test', 'describe', 'suite'];
// テストを登録する呼び出しの修飾子。これ以外（extend・use・info・step・configure など）は登録ではない。
const REGISTER = ['describe', 'serial', 'parallel', 'concurrent', 'sequential', 'each', 'for'];
// テストを飛ばす・限定する・失敗を期待に変える API。test.skip() / ctx.skip() / testInfo.fixme() などの形を問わない。
const DISABLING = ['skip', 'only', 'todo', 'fixme', 'skipIf', 'runIf', 'fails', 'fail'];
// test(name, options, fn) の options で許すキー（Vitest・Playwright 共通で、実行を省かないもの）。
const OPTION_KEYS = ['timeout', 'retry', 'repeats', 'concurrent', 'sequential', 'tag', 'annotation'];
const FUNCTIONS = ['ArrowFunctionExpression', 'FunctionExpression'];
const keyName = (node) => (node?.type === 'Identifier' ? node.name : typeof node?.value === 'string' ? node.value : null);
const checkLocation = (id, t, file = LEDGER, what = '場所') => {
  const bad = (why) => errors.push(`${file} ${id}: ${what} \`${t}\` ${why}`);
  if (t === '(なし)') return;
  let m;
  if ((m = t.match(/^npm run (\S+)$/))) { if (!(m[1] in npmScripts)) bad('の npm script が package.json に無い'); return; }
  if (/^cargo\s/.test(t)) return;
  if ((m = t.match(/^(\.github\/workflows\/[^#:]+)#(\S+)$/))) {
    if (!exists(m[1])) bad('のファイルが無い');
    else if (!workflowJobs(m[1].split('/').pop()).includes(m[2])) bad(`に job ${m[2]} が無い`);
    return;
  }
  if ((m = t.match(/^([^:]+)::(.+)$/))) {
    if (!exists(m[1])) bad('のファイルが無い');
    else if (/\.(test|spec)\.(tsx?|mjs)$/.test(m[1])) {
      if (!inspectTests(m[1]).some((title) => title.includes(m[2]))) bad('に該当するテスト名が無い');
    } else if (!read(m[1]).includes(m[2])) bad(`に「${m[2]}」が見つからない（リネームされた？）`);
    return;
  }
  if (!exists(t)) bad('が存在しない');
};
for (const chunk of guardPart.split(/^### /m).slice(1)) {
  const id = chunk.match(/^(G-\d+)/)?.[1];
  if (!id) { errors.push(`${LEDGER}: "### G-NNN" で始まらない見出し: ${chunk.split('\n')[0]}`); continue; }
  if (guardIds.has(id)) errors.push(`${LEDGER}: ID の重複 ${id}`);
  guardIds.add(id);
  const field = (k) => chunk.match(new RegExp(`^- ${k}: (.*)$`, 'm'))?.[1]?.trim();
  for (const k of REQUIRED) if (!field(k)) errors.push(`${LEDGER} ${id}: 「${k}」が無い`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(field('最終棚卸し') ?? '')) errors.push(`${LEDGER} ${id}: 最終棚卸しが YYYY-MM-DD ではない`);
  const state = field('状態');
  if (state && !['有効', '予定'].includes(state)) errors.push(`${LEDGER} ${id}: 状態は 有効 / 予定`);
  const locs = tokensOf(field('場所') ?? '');
  if (!locs.length) errors.push(`${LEDGER} ${id}: 場所がバッククォートで書かれていない`);
  for (const t of locs) {
    listed.add(t);
    if (state === '有効') checkLocation(id, t);
  }
}
for (const line of nonGuardPart.split('\n')) {
  const t = line.match(/^- `([^`]+)`/)?.[1];
  if (t) { listed.add(t); checkLocation('ガードではないもの', t); }
}
const listedPaths = [...listed].map((t) => t.split('::')[0]);
for (const f of readdirSync(join(root, 'scripts'))) {
  const p = `scripts/${f}`;
  if (!listedPaths.some((l) => l === p || l.startsWith(`${p}/`))) {
    errors.push(`${p} が台帳（${LEDGER}）に無い。ガードなら登録し、そうでなければ「ガードではないもの」へ理由を書く`);
  }
}
for (const wf of workflows.keys()) {
  for (const job of workflowJobs(wf)) {
    if (!listed.has(`.github/workflows/${wf}#${job}`)) {
      errors.push(`.github/workflows/${wf} の job ${job} が台帳（${LEDGER}）に無い`);
    }
  }
}

// 5. 受け入れ基準（.specs/quality/acceptance-criteria.md）とテスト
//   - A〜O の各項目は「AC-<節>-<番号> 本文 — 状態」。ID は節の英字と合い、重複しない
//   - [x] は「— 根拠: `場所`, …」を持ち、場所は台帳と同じ記法で実在する。
//     E2E（e2e/・e2e-native/）を根拠にするときは、引いたテスト名にその項目の ID が入っている
//   - [ ] は「— テストなし / 未実装 / 実機確認」のどれか（根拠があるなら [x] にする）
//   - テスト（e2e/・e2e-native/・src/ の *.test.ts(x)）に書かれた AC-X-N は、実在する項目を指す
const AC = '.specs/quality/acceptance-criteria.md';
const acIds = new Set();
{
  let section = null;
  for (const line of read(AC).split('\n')) {
    const h = line.match(/^## (?:([A-Z])\.)?/);
    if (h) { section = h[1] ?? null; continue; }
    const item = line.match(/^- \[([ x])\] (.*)$/);
    if (!item || !section) continue;
    const [, mark, body] = item;
    const idm = body.match(/^AC-([A-Z])-(\d+) /);
    if (!idm) { errors.push(`${AC}: ID（AC-${section}-N）で始まらない項目: ${body}`); continue; }
    const id = `AC-${idm[1]}-${idm[2]}`;
    if (idm[1] !== section) errors.push(`${AC} ${id}: ${section} 節にあるのに ID の節が ${idm[1]}`);
    if (acIds.has(id)) errors.push(`${AC}: ID の重複 ${id}`);
    acIds.add(id);
    const state = body.match(/ — (?:根拠: (.*)|テストなし|未実装|実機確認)/);
    if (!state) { errors.push(`${AC} ${id}: 末尾に「— 根拠: …」か「— テストなし / 未実装 / 実機確認」が無い`); continue; }
    if (mark === 'x') {
      const locs = state[1] === undefined ? [] : tokensOf(state[1]);
      if (!locs.length) { errors.push(`${AC} ${id}: [x] なのに根拠（バッククォートで囲んだテストの場所）が無い`); continue; }
      const own = new RegExp(`${id}(?!\\d)`);
      for (const t of locs) {
        checkLocation(id, t, AC, '根拠');
        const [file, text] = t.split('::');
        if (/^e2e(-native)?\//.test(file) && !own.test(text ?? '')) {
          errors.push(`${AC} ${id}: 根拠の E2E \`${t}\` のテスト名に ${id} が無い（テスト名を ID で始める。test-strategy.md §11）`);
        }
      }
    } else if (state[1] !== undefined) {
      errors.push(`${AC} ${id}: 根拠があるなら [x] にする`);
    }
  }
}
const testFiles = (dir, pick) => {
  if (!exists(dir)) return [];
  return readdirSync(join(root, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) return testFiles(rel, pick);
    return pick(name) ? [rel] : [];
  });
};
for (const f of [
  ...testFiles('e2e', (n) => n.endsWith('.ts')),
  ...testFiles('e2e-native', (n) => n.endsWith('.ts')),
  ...testFiles('src', (n) => /\.test\.tsx?$/.test(n)),
]) {
  inspectTests(f);
  for (const m of new Set(read(f).match(/AC-[A-Z]-\d+/g) ?? [])) {
    if (!acIds.has(m)) errors.push(`${f}: ${m} は ${AC} に無い（ID がずれた？）`);
  }
}

// 6. 組織課題台帳（.specs/org/issues.md）と PR テンプレート（AGENTS.md §11 / §12）
//   - 各項目は「### ORG-NNN 名前」。必須欄（測る数字・状態・最終確認日 を含む）がそろい、ID が重複しない
//   - 状態は 対策中 / 効果あり / 廃止、日付は YYYY-MM-DD
//   - PR テンプレートに「## 引き継ぎメモ」欄と、済んだこと / 次の一手 / 詰まっていること / 未コミットの変更 がある
const ORG = '.specs/org/issues.md';
const ORG_REQUIRED = ['起きた日', '出来事', '根本原因', '対策', '測る数字', '状態', '最終確認日'];
const orgIds = new Set();
if (!exists(ORG)) errors.push(`${ORG} が無い（組織課題台帳。AGENTS.md §12）`);
else {
  for (const chunk of read(ORG).split(/^### /m).slice(1)) {
    const id = chunk.match(/^(ORG-\d{3})(?!\d)/)?.[1];
    if (!id) { errors.push(`${ORG}: "### ORG-NNN" で始まらない見出し: ${chunk.split('\n')[0]}`); continue; }
    if (orgIds.has(id)) errors.push(`${ORG}: ID の重複 ${id}`);
    orgIds.add(id);
    const field = (k) => chunk.match(new RegExp(`^- ${k}: (.*)$`, 'm'))?.[1]?.trim();
    for (const k of ORG_REQUIRED) if (!field(k)) errors.push(`${ORG} ${id}: 「${k}」が無い`);
    for (const k of ['起きた日', '最終確認日']) {
      const v = field(k);
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) errors.push(`${ORG} ${id}: ${k}が YYYY-MM-DD ではない`);
    }
    const state = field('状態');
    if (state && !['対策中', '効果あり', '廃止'].includes(state)) errors.push(`${ORG} ${id}: 状態は 対策中 / 効果あり / 廃止`);
  }
  if (!orgIds.size) errors.push(`${ORG}: 項目（### ORG-NNN）が 1 つも無い`);
}
const PR_TEMPLATE = '.github/pull_request_template.md';
if (!exists(PR_TEMPLATE)) errors.push(`${PR_TEMPLATE} が無い（AGENTS.md §11）`);
else {
  const handoff = read(PR_TEMPLATE).split(/^## 引き継ぎメモ\s*$/m)[1]?.split(/^## /m)[0];
  if (handoff === undefined) errors.push(`${PR_TEMPLATE}: 「## 引き継ぎメモ」欄が無い`);
  else {
    for (const k of ['済んだこと', '次の一手', '詰まっていること', '未コミットの変更']) {
      if (!new RegExp(`^- ${k}:`, 'm').test(handoff)) errors.push(`${PR_TEMPLATE}: 引き継ぎメモに「- ${k}:」が無い`);
    }
  }
  const learning = read(PR_TEMPLATE).split(/^## 学び（ナレッジに足すもの）\s*$/m)[1]?.split(/^## /m)[0];
  if (learning === undefined) errors.push(`${PR_TEMPLATE}: 「## 学び（ナレッジに足すもの）」欄が無い（AGENTS.md §14）`);
  else if (!/^- ナレッジ:/m.test(learning)) errors.push(`${PR_TEMPLATE}: 学び欄に「- ナレッジ:」が無い`);
}

// 6b. アイデア台帳・育成台帳・技術ナレッジ（AGENTS.md §14 / §15）
//   - 台帳の各項目の必須欄・ID（名前）の重複・値・日付。育成台帳の手順書は実在する
//   - docs/knowledge/ の各ファイルに「- 最終確認日: YYYY-MM-DD」があり、索引（README.md）に載っている
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ledgerItems = (file, body, headingRe, what) => {
  const items = [];
  const seenIds = new Set();
  for (const chunk of body.split(/^### /m).slice(1)) {
    const id = chunk.match(headingRe)?.[1];
    if (!id) { errors.push(`${file}: ${what}で始まらない見出し: ${chunk.split('\n')[0]}`); continue; }
    if (seenIds.has(id)) errors.push(`${file}: 重複 ${id}`);
    seenIds.add(id);
    items.push({ id, field: (k) => chunk.match(new RegExp(`^- ${k}: (.*)$`, 'm'))?.[1]?.trim() });
  }
  if (!items.length) errors.push(`${file}: 項目が 1 つも無い`);
  return items;
};
const IDEAS = '.specs/ideas/ideas.md';
const IDEA_REQUIRED = ['出どころ', '出した人', 'エッセンス', '使い道', '静かさとの両立', '重さ', '状態', '判断理由', '日付'];
let ideaCount = 0;
if (!exists(IDEAS)) errors.push(`${IDEAS} が無い（アイデア台帳。AGENTS.md §14）`);
else {
  for (const { id, field } of ledgerItems(IDEAS, read(IDEAS), /^(IDEA-\d{3})(?!\d)/, '"### IDEA-NNN" ')) {
    ideaCount++;
    for (const k of IDEA_REQUIRED) if (!field(k)) errors.push(`${IDEAS} ${id}: 「${k}」が無い`);
    const source = field('出どころ');
    if (source && !/^(競合|別製品|概念|利用者の声|内部)(（.+）)?$/.test(source)) {
      errors.push(`${IDEAS} ${id}: 出どころは 競合 / 別製品 / 概念 / 利用者の声 / 内部（後ろに「（具体）」を足してよい）`);
    }
    const weight = field('重さ');
    if (weight && !['小', '中', '大'].includes(weight)) errors.push(`${IDEAS} ${id}: 重さは 小 / 中 / 大`);
    const state = field('状態');
    if (state && !/^(候補|採用（v\d+\.\d+\.\d+）|保留|見送り)$/.test(state)) {
      errors.push(`${IDEAS} ${id}: 状態は 候補 / 採用（v0.x.y） / 保留 / 見送り`);
    }
    const date = field('日付');
    if (date && !DATE.test(date)) errors.push(`${IDEAS} ${id}: 日付が YYYY-MM-DD ではない`);
  }
}
const GROWTH = '.specs/org/growth.md';
const GROWTH_REQUIRED = ['状態', 'AI の種類', '役割', '得意', '苦手', '手順書', '初回受け入れ率', '今の難しさ', '次に任せる難しさ', '最終確認日'];
let memberCount = 0;
if (!exists(GROWTH)) errors.push(`${GROWTH} が無い（育成台帳。AGENTS.md §15）`);
else {
  const members = read(GROWTH).split(/^## メンバー\s*$/m)[1];
  if (members === undefined) errors.push(`${GROWTH}: 「## メンバー」の節が無い`);
  for (const { id, field } of members === undefined ? [] : ledgerItems(GROWTH, members, /^(\S+)/, '"### 名前" ')) {
    memberCount++;
    for (const k of GROWTH_REQUIRED) if (!field(k)) errors.push(`${GROWTH} ${id}: 「${k}」が無い`);
    const state = field('状態');
    if (state && !/^(稼働中|停止中)/.test(state)) errors.push(`${GROWTH} ${id}: 状態は 稼働中 / 停止中 で始める`);
    const rate = field('初回受け入れ率');
    if (rate && !/^(未測定|\d+\/\d+（\d+%、.+）)$/.test(rate)) errors.push(`${GROWTH} ${id}: 初回受け入れ率は 未測定 か N/M（P%、期間）`);
    for (const k of ['今の難しさ', '次に任せる難しさ']) {
      const v = field(k);
      if (v && !/^L[1-4](?![\d])/.test(v)) errors.push(`${GROWTH} ${id}: ${k}は L1〜L4 で始める`);
    }
    const date = field('最終確認日');
    if (date && !DATE.test(date)) errors.push(`${GROWTH} ${id}: 最終確認日が YYYY-MM-DD ではない`);
    const books = tokensOf(field('手順書') ?? '');
    if (field('手順書') && !books.length) errors.push(`${GROWTH} ${id}: 手順書がバッククォートで書かれていない（無ければ \`(なし)\`）`);
    for (const t of books) if (t !== '(なし)' && (!t.startsWith('docs/playbooks/') || !exists(t))) {
      errors.push(`${GROWTH} ${id}: 手順書 \`${t}\` が docs/playbooks/ に無い`);
    }
  }
}
const KNOWLEDGE = 'docs/knowledge';
let knowledgeCount = 0;
if (!exists(`${KNOWLEDGE}/README.md`)) errors.push(`${KNOWLEDGE}/README.md が無い（技術ナレッジの索引。AGENTS.md §14）`);
else {
  const indexPart = read(`${KNOWLEDGE}/README.md`).split(/^## 索引\s*$/m)[1];
  if (indexPart === undefined) errors.push(`${KNOWLEDGE}/README.md: 「## 索引」の節が無い`);
  const index = tokensOf(indexPart ?? '');
  for (const f of readdirSync(join(root, KNOWLEDGE)).filter((n) => n.endsWith('.md') && n !== 'README.md' && !n.startsWith('_'))) {
    knowledgeCount++;
    const date = read(`${KNOWLEDGE}/${f}`).match(/^- 最終確認日: (.*)$/m)?.[1]?.trim();
    if (!date) errors.push(`${KNOWLEDGE}/${f}: 「- 最終確認日: YYYY-MM-DD」が無い`);
    else if (!DATE.test(date)) errors.push(`${KNOWLEDGE}/${f}: 最終確認日が YYYY-MM-DD ではない`);
    if (!index.includes(f)) errors.push(`${KNOWLEDGE}/${f} が索引（${KNOWLEDGE}/README.md）に無い`);
  }
  for (const t of index.filter((t) => /^[\w-]+\.md$/.test(t))) {
    if (!exists(`${KNOWLEDGE}/${t}`)) errors.push(`${KNOWLEDGE}/README.md: 索引の ${t} が無い`);
  }
}

// 7. テストの無効化と必須検査の欠落
//   JS/TS は AST、Rust はコメント・文字列を除いた属性の字句解析で見る（どちらも決定論的）。
//   正当な例外は scripts/test-exceptions.json に { file, rule, target, why } で書く。
//   使われなくなった例外と why の無い例外も誤りとして報告する（例外を残し続けない）。
function inspectTests(file) {
  if (testTitles.has(file)) return testTitles.get(file);
  const source = read(file);
  const { program, errors: syntaxErrors } = parseSync(file, source);
  for (const e of syntaxErrors) errors.push(`${file}: ${e.message}`);
  const titles = [];
  const lineOf = (node) => source.slice(0, node.start).split('\n').length;
  const fail = (node, rule, reason, target = String(lineOf(node))) => {
    if (!excepted(file, rule, target)) errors.push(`${file}:${lineOf(node)} ${reason}（${rule}）`);
  };
  // import { test as base } や const t = base.extend(...) で別名になったテスト API も追う。
  const apis = new Set(TEST_APIS);
  for (const s of program.body) {
    if (s.type !== 'ImportDeclaration') continue;
    for (const spec of s.specifiers) {
      if (spec.type === 'ImportSpecifier' && TEST_APIS.includes(keyName(spec.imported))) apis.add(spec.local.name);
    }
  }
  const chainOf = (callee) => {
    const parts = [];
    let node = callee;
    while (node.type === 'MemberExpression' || node.type === 'CallExpression') {
      if (node.type === 'CallExpression') node = node.callee;
      else {
        parts.unshift(node.computed ? keyName(node.property) ?? '<動的>' : node.property.name);
        node = node.object;
      }
    }
    return { root: node.type === 'Identifier' && apis.has(node.name) ? node.name : null, parts };
  };
  const collect = (node, fn) => {
    fn(node);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach((item) => { if (item?.type) collect(item, fn); });
      else if (child?.type) collect(child, fn);
    }
  };
  collect(program, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init?.type === 'CallExpression') {
      const { root, parts } = chainOf(node.init.callee);
      if (root && parts.at(-1) === 'extend') apis.add(node.id.name);
    }
  });

  function inspectCall(call, ancestors) {
    const { root, parts } = chainOf(call.callee);
    if (!root) return;
    const name = [root, ...parts].join('.');
    if (parts.includes('<動的>')) return fail(call, 'dynamic', `${name}: 修飾子を静的に確かめられない`);
    if (parts.some((p) => !REGISTER.includes(p))) return; // skip 等は MemberExpression 側で報告する
    // .each([...]) / .for([...]) の呼び出しそのもの。空の表ではテストが 1 つも登録されない。
    if (call.callee.type === 'MemberExpression' && ['each', 'for'].includes(parts.at(-1))) {
      if (call.arguments[0]?.type === 'ArrayExpression' && call.arguments[0].elements.length === 0) {
        fail(call, 'empty-each', `${name}: 空の表でテストが登録されない`);
      }
      return;
    }
    // if・三項・&&・|| の下で登録すると、条件しだいでテストが消える（関数の境界までさかのぼる）。
    for (let i = ancestors.length - 1; i >= 0 && !FUNCTIONS.includes(ancestors[i].type) &&
      ancestors[i].type !== 'FunctionDeclaration'; i--) {
      if (['IfStatement', 'ConditionalExpression', 'LogicalExpression', 'SwitchStatement'].includes(ancestors[i].type)) {
        return fail(call, 'conditional', `${name}: 条件つきで登録されている`);
      }
    }
    const [title, ...args] = call.arguments;
    if (typeof title?.value === 'string') titles.push(title.value);
    else if (title?.type === 'TemplateLiteral') titles.push(...title.quasis.map((q) => q.value.cooked ?? ''));
    const bodyIndex = args.findIndex((arg) => FUNCTIONS.includes(arg.type));
    if (bodyIndex < 0) return fail(call, 'no-body', `${name}: 本体が無い（関数リテラルで書く）`);
    for (const [i, arg] of args.entries()) {
      if (i === bodyIndex) continue;
      if (arg.type === 'NumericLiteral' || (arg.type === 'Literal' && typeof arg.value === 'number')) continue;
      if (arg.type !== 'ObjectExpression') {
        fail(arg, 'options', `${name}: options を静的に確かめられない（オブジェクトリテラルで書く）`);
        continue;
      }
      for (const prop of arg.properties) {
        const key = prop.type === 'SpreadElement' ? '...' : keyName(prop.key);
        if (!OPTION_KEYS.includes(key)) fail(prop, 'options', `${name}: options の ${key} は実行を省くか確かめられない`);
      }
    }
    const body = args[bodyIndex].body;
    if (body.type !== 'BlockStatement') return;
    if (body.body.every((s) => s.type === 'EmptyStatement')) return fail(call, 'empty-body', `${name}: 空本体`);
  }

  // 祖先をたどれるよう自前で歩く。本体の途中の return（if (...) return; など）は条件しだいで残りの検証を飛ばすので、
  // テスト本体の関数に直接属する return だけを見る（describe の本体・フック・test.step は見ない）。
  function visit(node, ancestors) {
    if (node.type === 'CallExpression') inspectCall(node, ancestors);
    if (node.type === 'MemberExpression') {
      const prop = node.computed ? keyName(node.property) : node.property.name;
      if (DISABLING.includes(prop)) fail(node, 'disabled', `.${prop}: テストが無効・限定・失敗前提になっている`);
    }
    if (node.type === 'ObjectPattern') {
      for (const p of node.properties) {
        if (p.type === 'Property' && DISABLING.includes(keyName(p.key))) {
          fail(p, 'disabled', `{ ${keyName(p.key)} }: テストを無効にする関数を取り出している`);
        }
      }
    }
    if (node.type === 'ReturnStatement') checkEarlyReturn(node, ancestors);
    const next = [...ancestors, node];
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach((item) => { if (item?.type) visit(item, next); });
      else if (child?.type) visit(child, next);
    }
  }
  function checkEarlyReturn(ret, ancestors) {
    const fnIndex = ancestors.findLastIndex((a) => FUNCTIONS.includes(a.type) || a.type === 'FunctionDeclaration');
    const fn = ancestors[fnIndex];
    const call = ancestors[fnIndex - 1];
    if (!fn || call?.type !== 'CallExpression' || !call.arguments.includes(fn)) return;
    const { root, parts } = chainOf(call.callee);
    if (!root || parts.some((p) => !REGISTER.includes(p)) || parts.includes('describe') || ['describe', 'suite'].includes(root)) return;
    if (fn.body.type !== 'BlockStatement') return;
    const statements = fn.body.body;
    if (ancestors[fnIndex + 2] === undefined && ret === statements.at(-1)) return; // 末尾の return は可
    fail(ret, 'early-return', `${[root, ...parts].join('.')}: 本体の途中で return している（条件つきの省略）`);
  }
  visit(program, []);
  testTitles.set(file, titles);
  return titles;
}

for (const f of testFiles('scripts', (n) => /\.test\.mjs$/.test(n))) inspectTests(f);

// Rust: #[ignore]・cfg_attr(…, ignore)・テストやテストを含む mod に付いた cfg(test) 以外の cfg・空本体。
// 文字列（raw 文字列を含む）・文字・コメントの中身は空白にしてから見る。
function blankRust(src) {
  const re = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|b?r(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^\\"])*"|b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^\\'\n])'/g;
  return src.replace(re, (m) => m.replace(/[^\n]/g, ' '));
}
const matchBrace = (text, open) => {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return text.length;
};
for (const f of testFiles('src-tauri/src', (n) => n.endsWith('.rs'))) {
  const text = blankRust(read(f));
  const lineAt = (i) => text.slice(0, i).split('\n').length;
  const items = [];
  const itemRe = /((?:#\[[^\]]*\]\s*)+)(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)*(fn|mod)\s+(\w+)/g;
  for (const m of text.matchAll(itemRe)) {
    const attrs = [...m[1].matchAll(/#\[\s*([^\]]*?)\s*\]/g)].map((a) => a[1].replace(/\s+/g, ''));
    const open = text.indexOf('{', m.index + m[0].length);
    const semi = text.indexOf(';', m.index + m[0].length);
    const hasBody = open >= 0 && (semi < 0 || open < semi);
    items.push({ kind: m[2], name: m[3], attrs, start: m.index, end: hasBody ? matchBrace(text, open) : m.index, open });
  }
  const cfgsOf = (item) => item.attrs.filter((a) => /^cfg\(/.test(a) && a !== 'cfg(test)');
  for (const a of text.matchAll(/#\[\s*(ignore\b|cfg_attr\([^\]]*\bignore\b)/g)) {
    errors.push(`${f}:${lineAt(a.index)} #[${a[1].trim()}…] でテストが無効（rust-ignore）`);
  }
  for (const t of items.filter((i) => i.kind === 'fn' && i.attrs.some((a) => /^(?:\w+::)*test$/.test(a)))) {
    const mods = items.filter((i) => i.kind === 'mod' && i.start < t.start && t.start < i.end);
    const cfgs = [...mods.flatMap(cfgsOf), ...cfgsOf(t)];
    if (cfgs.length && !excepted(f, 'rust-cfg', t.name)) {
      errors.push(`${f}:${lineAt(t.start)} fn ${t.name}: ${cfgs.join(' ')} で CI で走らない可能性がある（rust-cfg）`);
    }
    const body = text.slice(t.open + 1, t.end).replace(/\s|;/g, '');
    if (body === '' || body === 'Ok(())') errors.push(`${f}:${lineAt(t.start)} fn ${t.name} は空本体（rust-empty）`);
  }
}
{
  const cargo = read('src-tauri/Cargo.toml');
  for (const m of cargo.matchAll(/^\s*(test|autotests|harness)\s*=\s*false\b/gm)) {
    errors.push(`src-tauri/Cargo.toml: ${m[1]} = false でテストが走らない（rust-cargo）`);
  }
}

// 必須の npm script は中身ごと固定する。check から test を外す・-t で絞る・echo に置き換える、を止める。
// 変えるときはここと CI の両方を揃える（意図して変えたことが差分に残る）。
const REQUIRED_SCRIPTS = {
  typecheck: 'tsc --noEmit',
  test: 'vitest run',
  check: 'npm run typecheck && npm run test',
  lint: 'oxlint --type-aware --deny-warnings --report-unused-disable-directives src e2e e2e-native *.config.ts',
  'check:drift': 'node scripts/check-drift.mjs',
  'check:bundle': 'node scripts/check-bundle-size.mjs',
  build: 'tsc --noEmit && vite build',
  e2e: 'playwright test',
  'e2e:native:build': 'tauri build --debug --no-bundle --config src-tauri/tauri.e2e.conf.json',
  'e2e:native': 'playwright test --config playwright.native.config.ts',
  'tauri:build': 'tauri build',
};
for (const [script, expected] of Object.entries(REQUIRED_SCRIPTS)) {
  if (npmScripts[script] !== expected) {
    errors.push(`package.json: 必須の npm script ${script} が「${expected}」と違う（${JSON.stringify(npmScripts[script] ?? null)}）`);
  }
  for (const hook of [`pre${script}`, `post${script}`]) {
    if (npmScripts[hook] !== undefined) errors.push(`package.json: ${hook} が必須の npm script ${script} に割り込んでいる`);
  }
}

// テストの設定で対象を絞る・除外する・0 件で成功させることを止める。キーは許可リスト、include は固定。
function configObject(file, pick) {
  if (!exists(file)) return errors.push(`${file} が無い`), null;
  const { program } = parseSync(file, read(file));
  const exp = program.body.find((s) => s.type === 'ExportDefaultDeclaration')?.declaration;
  const obj = exp?.type === 'CallExpression' ? exp.arguments[0] : exp;
  const target = obj?.type === 'ObjectExpression' ? pick(obj) : null;
  if (target?.type !== 'ObjectExpression') errors.push(`${file}: 設定をオブジェクトリテラルとして読めない`);
  return target?.type === 'ObjectExpression' ? target : null;
}
const propOf = (obj, key) => obj.properties.find((p) => p.type !== 'SpreadElement' && keyName(p.key) === key)?.value;
function checkConfigKeys(file, obj, allowedKeys) {
  for (const p of obj?.properties ?? []) {
    const key = p.type === 'SpreadElement' ? '...' : keyName(p.key);
    if (!allowedKeys.includes(key)) errors.push(`${file}: 設定の ${key} はテストの対象を変えうるので許可していない`);
  }
}
{
  const file = 'vitest.config.ts';
  const t = configObject(file, (o) => propOf(o, 'test'));
  checkConfigKeys(file, t, ['environment', 'include']);
  const include = t && propOf(t, 'include');
  const globs = include?.type === 'ArrayExpression' ? include.elements.map((e) => e?.value) : [];
  const expected = ['src/**/*.test.ts', 'src/**/*.test.tsx', ...testFiles('scripts', (n) => /\.test\.mjs$/.test(n))];
  if (JSON.stringify([...globs].sort()) !== JSON.stringify([...expected].sort())) {
    errors.push(`${file}: test.include が ${JSON.stringify(expected)} と違う（${JSON.stringify(globs)}）`);
  }
}
for (const [file, dir] of [['playwright.config.ts', 'e2e'], ['playwright.native.config.ts', 'e2e-native']]) {
  const o = configObject(file, (x) => x);
  const allowedKeys = ['testDir', 'fullyParallel', 'forbidOnly', 'retries', 'workers', 'timeout', 'reporter',
    'outputDir', 'use', 'projects', 'webServer', 'expect'];
  if (dir === 'e2e-native') allowedKeys.push('globalSetup');
  checkConfigKeys(file, o, allowedKeys);
  if (o && propOf(o, 'testDir')?.value !== dir) errors.push(`${file}: testDir が ${dir} でない`);
  const projects = o && propOf(o, 'projects');
  for (const p of projects?.type === 'ArrayExpression' ? projects.elements : []) {
    if (p?.type === 'ObjectExpression') checkConfigKeys(`${file} projects`, p, ['name', 'use']);
    else errors.push(`${file}: projects の要素をオブジェクトリテラルとして読めない`);
  }
}

// 同じコマンドが別の job・コメント・echo 内にあっても代用できない。release は版確定後に順に通す。
const frontend = ['npm run check', 'npm run lint', 'npm run check:drift', 'npm run build', 'npm run check:bundle'];
const rust = ['cargo test --locked', 'cargo clippy --locked --all-targets -- -D warnings'];
const web = ['npx playwright install chromium', 'npm run e2e'];
const native = ['npm run e2e:native:build', 'npm run e2e:native'];
const release = [
  'npm ci', 'node scripts/bump-version.mjs "$VERSION_SPEC"',
  ...frontend, ...rust, ...web, ...native,
  'node scripts/release-artifact.mjs clean',
  'npm run tauri:build',
  'node scripts/release-artifact.mjs record "${{ steps.bump.outputs.version }}"',
  'node scripts/verify-nsis-upgrade.mjs',
  'node scripts/release-artifact.mjs verify',
];
const SHELLS = [undefined, 'bash', 'pwsh'];
function requireSteps(wf, id, commands) {
  const workflow = parse(read(`.github/workflows/${wf}`)) ?? {};
  const job = workflows.get(wf)?.[id];
  const mandatory = (item) => item && item.if === undefined && !item['continue-on-error'];
  // shell を差し替えると run の中身を実行しない形にできる（shell: "echo {0}" など）。
  for (const [where, shell] of [['defaults', workflow.defaults?.run?.shell], ['job の defaults', job?.defaults?.run?.shell]]) {
    if (!SHELLS.includes(shell)) errors.push(`${wf}#${id}: ${where} の shell「${shell}」は許可していない`);
  }
  const steps = mandatory(job) && Array.isArray(job.steps) ? job.steps : [];
  let last = -1;
  for (const command of commands) {
    const dir = command.startsWith('cargo ') ? 'src-tauri' : '.';
    const index = steps.findIndex((step, i) => i > last && mandatory(step) && SHELLS.includes(step.shell) &&
      typeof step.run === 'string' && step.run.trim() === command && (step['working-directory'] ?? '.') === dir);
    if (index < 0) errors.push(`${wf}#${id}: 必須ステップが無いか実行順が違う: ${command}`);
    else last = index;
  }
}
requireSteps('ci.yml', 'frontend', ['npm ci', ...frontend]);
requireSteps('ci.yml', 'rust', rust);
requireSteps('e2e.yml', 'web', ['npm ci', ...web]);
requireSteps('e2e.yml', 'native', ['npm ci', ...native]);
requireSteps('release.yml', 'release', release);

// release.yml の成果物 1 本限定・旧版更新検証・公開直前 SHA-256 同一性ゲート（G-011 / G-013）
{
  const wfFile = '.github/workflows/release.yml';
  const workflow = parse(read(wfFile)) ?? {};
  const job = workflow.jobs?.release;
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  if (workflow.defaults?.run?.shell !== 'bash') {
    errors.push(`release.yml#release: defaults.run.shell は bash（-eo pipefail）で固定する（G-011 / G-013）`);
  }
  for (const step of steps) {
    if (step['continue-on-error']) errors.push(`release.yml#release: ステップ「${step.name ?? step.run}」に continue-on-error を付けられない（G-011 / G-013）`);
    if (step.shell !== undefined) errors.push(`release.yml#release: ステップ「${step.name ?? step.run}」で shell を上書きできない（G-011 / G-013）`);
  }
  const findOnly = (label, match) => {
    const found = steps.map((step, index) => ({ step, index })).filter(({ step }) => match(step));
    if (found.length !== 1) {
      errors.push(`release.yml#release: ${label} ステップが 1 つではない（${found.length} 件。G-011 / G-013）`);
      return null;
    }
    return found[0];
  };
  const expectedArtifactEnv = {
    INSTALLER_PATH: '${{ steps.artifact.outputs.path }}',
    INSTALLER_SHA256: '${{ steps.artifact.outputs.sha256 }}',
  };
  const hasEnv = (step, expected) => Object.entries(expected).every(([k, v]) => step?.env?.[k] === v);

  const clean = findOnly('出力先清掃（release-artifact.mjs clean）', (s) => s.run?.trim() === 'node scripts/release-artifact.mjs clean');
  const build = findOnly('インストーラビルド（npm run tauri:build）', (s) => s.run?.trim() === 'npm run tauri:build');
  const record = findOnly('単一 exe 記録（release-artifact.mjs record）', (s) => s.run?.trim() === 'node scripts/release-artifact.mjs record "${{ steps.bump.outputs.version }}"');
  const upgrade = findOnly('旧版更新・データ保全検証（verify-nsis-upgrade.mjs）', (s) => s.run?.trim() === 'node scripts/verify-nsis-upgrade.mjs');
  const preTagVerify = findOnly('tag 前 SHA-256 照合（release-artifact.mjs verify）', (s) => s.run?.trim() === 'node scripts/release-artifact.mjs verify');
  const tag = findOnly('tag push', (s) => typeof s.run === 'string' && s.run.includes('git push'));
  const publish = findOnly('Release 公開（gh release create）', (s) => typeof s.run === 'string' && s.run.includes('gh release create'));

  if (clean && build && clean.index !== build.index - 1) {
    errors.push('release.yml#release: 出力先清掃は npm run tauri:build の直前に置く（G-013）');
  }
  if (build && record) {
    if (record.index !== build.index + 1) errors.push('release.yml#release: 単一 exe 記録は npm run tauri:build の直後に置く（G-013）');
    if (record.step.id !== 'artifact') errors.push('release.yml#release: 単一 exe 記録ステップの id は artifact にする（G-013）');
  }
  if (record && upgrade) {
    if (upgrade.index <= record.index) errors.push('release.yml#release: 旧版更新検証は単一 exe 記録の後に置く（G-011 / G-013）');
    if (upgrade.step.if !== undefined) errors.push('release.yml#release: 旧版更新検証は dry_run を含め無条件で実行する（G-011 / G-013）');
    if (!hasEnv(upgrade.step, {
      ...expectedArtifactEnv,
      EXPECTED_VERSION: '${{ steps.bump.outputs.version }}',
      GH_TOKEN: '${{ github.token }}',
      QUIET_ALLOW_NSIS_INSTALL: '1',
    })) {
      errors.push('release.yml#release: 旧版更新検証の env に INSTALLER_PATH・INSTALLER_SHA256・EXPECTED_VERSION・GH_TOKEN・QUIET_ALLOW_NSIS_INSTALL=1 が揃っていない（G-011 / G-013）');
    }
    if (upgrade.step.env?.QUIET_NSIS_BASELINE_FALLBACK !== undefined) {
      errors.push('release.yml#release: 旧版更新検証で QUIET_NSIS_BASELINE_FALLBACK を設定して実 v0.1.9 検証を緩和しない（G-011）');
    }
  }
  if (upgrade && preTagVerify && preTagVerify.index <= upgrade.index) {
    errors.push('release.yml#release: tag 前 SHA-256 照合は旧版更新検証の後に置く（G-013）');
  }
  if (preTagVerify && !hasEnv(preTagVerify.step, expectedArtifactEnv)) {
    errors.push('release.yml#release: tag 前 SHA-256 照合の env に記録した INSTALLER_PATH と INSTALLER_SHA256 が無い（G-013）');
  }
  if (preTagVerify && tag && preTagVerify.index !== tag.index - 1) {
    errors.push('release.yml#release: tag 前 SHA-256 照合は tag push の直前に置く（G-013）');
  }
  if (tag && tag.step.if !== '${{ !inputs.dry_run }}') {
    errors.push('release.yml#release: tag push ステップは dry_run で動かさない条件（!inputs.dry_run）を保つ（G-011）');
  }
  if (tag && publish) {
    if (publish.index <= tag.index) errors.push('release.yml#release: Release 公開は tag push の後に置く（G-011 / G-013）');
    if (publish.step.if !== '${{ !inputs.dry_run }}') errors.push('release.yml#release: Release 公開は dry_run で動かさない条件（!inputs.dry_run）を保つ（G-011）');
    if (!hasEnv(publish.step, expectedArtifactEnv)) {
      errors.push('release.yml#release: Release 公開の env に記録した INSTALLER_PATH と INSTALLER_SHA256 が無い（G-013）');
    }
    const runLines = publish.step.run.trim().split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (runLines[0] !== 'node scripts/release-artifact.mjs verify') {
      errors.push('release.yml#release: Release 公開ステップの先頭で node scripts/release-artifact.mjs verify を実行する（G-013）');
    }
    if (runLines.at(-1) !== '"$INSTALLER_PATH"') {
      errors.push('release.yml#release: Release 公開ステップは照合した "$INSTALLER_PATH" だけを添付する（G-013）');
    }
    if (/\.exe|set \+e/.test(publish.step.run)) {
      errors.push('release.yml#release: Release 公開ステップに .exe の直書きや set +e を含めない（G-013）');
    }
  }
}

// 8. 実アプリの E2E が利用者の画面のフォーカスを奪わない（G-027）と、CDP へつなぐ前にアプリのページを待つ（G-028）
//   - e2e-native/ のコードに、窓の前面化・OS のキー入力・クリップボードの API が無い（AST の名前と文字列で見る。コメントは見ない）
//   - Frontend（src/ の本体）が Tauri の窓を前面化しない。Rust の前面化は src-tauri/src/window_focus.rs だけが行う
//   - 新しい窓を作る Rust は focused を指定する（E2E の focus: false を引き継ぐ）
//   - src-tauri/tauri.e2e.conf.json の窓は focus: false で、隠れた窓でも描画を止めない
//   - e2e-native/fixtures.ts は connectOverCDP の前に /json/list で type が page のアプリのページを待つ
//   正当な例外は scripts/test-exceptions.json に { file, rule: "focus-steal", target: 名前, why } で書く。
const FOCUS_STEALERS = ['bringToFront', 'setFocus', 'set_focus', 'unminimize', 'SetForegroundWindow', 'SendInput',
  'SendKeys', 'keybd_event', 'mouse_event', 'AppActivate', 'clipboard', 'robotjs', 'nut-js', 'nircmd'];
const stealerIn = (text) => FOCUS_STEALERS.find((name) => text.toLowerCase().includes(name.toLowerCase()));
function checkFocusStealers(file, pick) {
  const { source, program } = parseFile(file);
  const lineOf = (node) => source.slice(0, node.start).split('\n').length;
  const walk = (node) => {
    const texts = [];
    if (node.type === 'Identifier' || node.type === 'PrivateIdentifier') texts.push(node.name);
    if ((node.type === 'Literal' || node.type === 'StringLiteral') && typeof node.value === 'string') texts.push(node.value);
    if (node.type === 'TemplateElement') texts.push(node.value.cooked ?? node.value.raw ?? '');
    for (const text of texts) {
      const hit = pick(text);
      if (hit && !excepted(file, 'focus-steal', hit)) {
        errors.push(`${file}:${lineOf(node)} ${hit}: 利用者の画面のフォーカスを奪う API を使っている（focus-steal、G-027）`);
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach((item) => { if (item?.type) walk(item); });
      else if (child?.type) walk(child);
    }
  };
  walk(program);
}
for (const f of testFiles('e2e-native', (n) => /\.(?:ts|mts|js|mjs)$/.test(n))) checkFocusStealers(f, stealerIn);
for (const f of testFiles('src', (n) => /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n))) {
  checkFocusStealers(f, (text) => ['setFocus', 'unminimize', 'requestUserAttention'].find((name) => text === name));
}
for (const f of testFiles('src-tauri/src', (n) => n.endsWith('.rs'))) {
  const text = blankRust(read(f));
  const lineAt = (i) => text.slice(0, i).split('\n').length;
  if (f !== 'src-tauri/src/window_focus.rs') {
    for (const m of text.matchAll(/\.\s*(set_focus|unminimize)\s*\(|\b(SetForegroundWindow|SendInput|keybd_event)\b/g)) {
      const name = m[1] ?? m[2];
      if (!excepted(f, 'focus-steal', name)) {
        errors.push(`${f}:${lineAt(m.index)} ${name}: 窓の前面化は window_focus::bring_to_front を通す（focus-steal、G-027）`);
      }
    }
  }
  for (const m of text.matchAll(/WebviewWindowBuilder::new\s*\(/g)) {
    if (!/\.focused\s*\(/.test(text)) {
      errors.push(`${f}:${lineAt(m.index)} WebviewWindowBuilder: focused を指定していない（E2E の focus: false を引き継がない。G-027）`);
    }
  }
}
{
  const file = 'src-tauri/tauri.e2e.conf.json';
  if (!exists(file)) errors.push(`${file} が無い（G-027）`);
  else {
    const windows = JSON.parse(read(file)).app?.windows ?? [];
    if (windows.length === 0) errors.push(`${file}: app.windows が無い（G-027）`);
    for (const w of windows) {
      if (w.focus !== false) errors.push(`${file}: 窓 ${w.label} が focus: false でない（起動時に前面へ出る。G-027）`);
      const disabled = (w.additionalBrowserArgs ?? '').match(/--disable-features=(\S+)/g) ?? [];
      // --disable-features は最後の 1 つだけが効くので、1 つにまとめる。
      if (disabled.length !== 1 || !disabled[0].split(/[=,]/).includes('CalculateNativeWinOcclusion')) {
        errors.push(`${file}: 窓 ${w.label} の --disable-features を 1 つにまとめ、CalculateNativeWinOcclusion を含める（隠れた窓で描画が止まる。G-027）`);
      }
    }
  }
}
{
  // G-028:
  //   (1) playwright.native.config.ts に globalSetup が設定され、指しているファイルが実在する
  //   (2) e2e-native/ 配下で connectOverCDP を呼ぶすべてのファイルが /json/list で type === "page" を待つ
  //   (3) e2e-native の起動失敗リカバリ経路（fixtures.ts の launch と globalSetup）で EBWebView のクリーンアップを維持する
  const nativeConfig = configObject('playwright.native.config.ts', (x) => x);
  const globalSetupProp = nativeConfig && propOf(nativeConfig, 'globalSetup');
  const globalSetupPath =
    globalSetupProp && (globalSetupProp.type === 'Literal' || globalSetupProp.type === 'StringLiteral') &&
    typeof globalSetupProp.value === 'string'
      ? globalSetupProp.value.replace(/^\.\//, '')
      : null;
  if (!globalSetupPath) {
    errors.push('playwright.native.config.ts: globalSetup が静的文字列で設定されていない（WebView2 事前ウォームアップが無い。G-028）');
  } else if (!exists(globalSetupPath)) {
    errors.push(`playwright.native.config.ts: globalSetup のファイル ${globalSetupPath} が存在しない（G-028）`);
  }

  const nativeFiles = testFiles('e2e-native', (n) => /\.(?:ts|mts|js|mjs)$/.test(n));
  let totalCdpCalls = 0;

  const walkAst = (node, fn) => {
    fn(node);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach((item) => { if (item?.type) walkAst(item, fn); });
      else if (child?.type) walkAst(child, fn);
    }
  };
  const inspectSignals = (node) => {
    const signals = { hasLocalAppData: false, hasEbWebView: false, hasRm: false, callees: new Set() };
    walkAst(node, (n) => {
      if (n.type === 'Identifier' && n.name === 'LOCALAPPDATA') signals.hasLocalAppData = true;
      if ((n.type === 'Literal' || n.type === 'StringLiteral') && typeof n.value === 'string') {
        if (n.value === 'LOCALAPPDATA') signals.hasLocalAppData = true;
        if (n.value.includes('EBWebView')) signals.hasEbWebView = true;
      }
      if (n.type === 'TemplateElement') {
        const text = n.value.cooked ?? n.value.raw ?? '';
        if (text.includes('EBWebView')) signals.hasEbWebView = true;
      }
      if (n.type === 'CallExpression') {
        if (n.callee.type === 'Identifier') {
          signals.callees.add(n.callee.name);
          if (n.callee.name === 'rm' || n.callee.name === 'rmSync') signals.hasRm = true;
        } else if (n.callee.type === 'MemberExpression') {
          const prop = n.callee.computed ? keyName(n.callee.property) : n.callee.property?.name;
          if (prop === 'rm' || prop === 'rmSync') signals.hasRm = true;
        }
      }
    });
    return signals;
  };
  const resolveRelativeNativeFile = (fromFile, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = join(dirname(fromFile), spec).replace(/\\/g, '/');
    for (const candidate of [base, `${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`]) {
      if (nativeFiles.includes(candidate)) return candidate;
    }
    return null;
  };

  // ファイルごとの関数定義・import・関数シグナルを集める
  const fileFuncs = new Map();
  const fileImports = new Map();
  const fnSignals = new Map();
  const fnKey = (f, name) => `${f}::${name}`;

  for (const file of nativeFiles) {
    const { source, program } = parseFile(file);
    const calls = [];
    const walkCdp = (node, fn) => {
      const isFn = FUNCTIONS.includes(node.type) || node.type === 'FunctionDeclaration';
      const owner = isFn ? node : fn;
      if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
        const prop = node.callee.computed ? keyName(node.callee.property) : node.callee.property?.name;
        if (prop === 'connectOverCDP') calls.push({ call: node, fn: owner });
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach((item) => { if (item?.type) walkCdp(item, owner); });
        else if (child?.type) walkCdp(child, owner);
      }
    };
    walkCdp(program, null);
    if (calls.length > 0) {
      totalCdpCalls += calls.length;
      if (!source.includes('/json/list')) errors.push(`${file}: /json/list で CDP の target を見ていない（G-028）`);
      for (const { call, fn } of calls) {
        const before = fn ? source.slice(fn.start, call.start) : source.slice(0, call.start);
        if (!/\.type\s*===\s*["']page["']/.test(before)) {
          errors.push(`${file}:${source.slice(0, call.start).split('\n').length} connectOverCDP の前に、type が page のアプリのページを待っていない（G-028）`);
        }
      }
    }

    const funcs = new Map();
    const imports = new Map();
    for (const stmt of program.body) {
      if (stmt.type === 'ImportDeclaration' && typeof stmt.source?.value === 'string') {
        const target = resolveRelativeNativeFile(file, stmt.source.value);
        if (target) {
          for (const spec of stmt.specifiers ?? []) {
            if (spec.type === 'ImportSpecifier') {
              const imported = keyName(spec.imported);
              if (imported) imports.set(spec.local.name, fnKey(target, imported));
            }
          }
        }
      }
      const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
      if (decl?.type === 'FunctionDeclaration' && decl.id?.name) {
        funcs.set(decl.id.name, decl);
      } else if (decl?.type === 'VariableDeclaration') {
        for (const d of decl.declarations ?? []) {
          if (d.id?.type === 'Identifier' && d.init && FUNCTIONS.includes(d.init.type)) {
            funcs.set(d.id.name, d.init);
          }
        }
      }
    }
    fileFuncs.set(file, funcs);
    fileImports.set(file, imports);
    for (const [name, node] of funcs) {
      fnSignals.set(fnKey(file, name), inspectSignals(node));
    }
  }

  if (totalCdpCalls === 0) errors.push('e2e-native/: connectOverCDP が無い（G-028 の検査対象が消えた）');

  // 関数呼び出し・import をたどって LOCALAPPDATA + EBWebView + rm の到達を不動点計算する
  let changed = true;
  while (changed) {
    changed = false;
    for (const [file, funcs] of fileFuncs) {
      const imports = fileImports.get(file);
      for (const name of funcs.keys()) {
        const sig = fnSignals.get(fnKey(file, name));
        for (const callee of sig.callees) {
          const targetKey = funcs.has(callee) ? fnKey(file, callee) : imports.get(callee);
          const targetSig = targetKey ? fnSignals.get(targetKey) : null;
          if (!targetSig) continue;
          for (const flag of ['hasLocalAppData', 'hasEbWebView', 'hasRm']) {
            if (targetSig[flag] && !sig[flag]) {
              sig[flag] = true;
              changed = true;
            }
          }
        }
      }
    }
  }
  const isEbCleanupKey = (key) => {
    const sig = fnSignals.get(key);
    return Boolean(sig && sig.hasLocalAppData && sig.hasEbWebView && sig.hasRm);
  };
  const catchDoesEbCleanup = (file, catchNode) => {
    const sig = inspectSignals(catchNode.body);
    if (sig.hasLocalAppData && sig.hasEbWebView && sig.hasRm) return true;
    const funcs = fileFuncs.get(file) ?? new Map();
    const imports = fileImports.get(file) ?? new Map();
    for (const callee of sig.callees) {
      const targetKey = funcs.has(callee) ? fnKey(file, callee) : imports.get(callee);
      if (targetKey && isEbCleanupKey(targetKey)) return true;
    }
    return false;
  };

  if (!exists('e2e-native/fixtures.ts')) {
    errors.push('e2e-native/fixtures.ts が無い（G-028）');
  } else {
    const launchFn = fileFuncs.get('e2e-native/fixtures.ts')?.get('launch');
    const catches = [];
    if (launchFn) {
      walkAst(launchFn, (n) => { if (n.type === 'CatchClause') catches.push(n); });
    }
    if (!catches.some((c) => catchDoesEbCleanup('e2e-native/fixtures.ts', c))) {
      errors.push('e2e-native/fixtures.ts: launch() の起動失敗 catch 経路に EBWebView（LOCALAPPDATA）のクリーンアップが無い（G-028）');
    }
  }

  if (globalSetupPath && exists(globalSetupPath) && nativeFiles.includes(globalSetupPath)) {
    const { program } = parseFile(globalSetupPath);
    const catches = [];
    walkAst(program, (n) => { if (n.type === 'CatchClause') catches.push(n); });
    if (!catches.some((c) => catchDoesEbCleanup(globalSetupPath, c))) {
      errors.push(`${globalSetupPath}: ウォームアップ失敗時の catch 経路に EBWebView（LOCALAPPDATA）のクリーンアップが無い（G-028）`);
    }
  }
}

// G-029: 実アプリの E2E で、入力のあとに「点が無い」ことだけで保存を待たない。
//   入力（keyboard.type / keyboard.insertText / replaceBody）のあと、
//   (1) 点が出た（dirtyDot の toBeVisible）ことを見る前に dirtyDot の toHaveCount(0) を待つと、
//       点が出る前に空振りで通り保存を確かめない、または自動保存の 700ms と保存の IO を 1 つの待ちに押し込む（run 50064255930）。
//   (2) 点が出たのを見た直後に、ディスクの中身（expect.poll の read / readFile）より先に dirtyDot の toHaveCount(0) を待つと、
//       自動保存の 700ms と保存の IO（初回は sync_all 3 回）を 1 つの 5 秒待ちに押し込む。
//   同じブロックの文を順に見る（入力 → 点が出た → ディスクの中身 → 点が無い の順でなければ止める）。
//   正当な例外は scripts/test-exceptions.json に { file, rule: "vacuous-save-wait", target: 行番号, why } で書く。
{
  const INPUT = /\.keyboard\.(?:type|insertText)\s*\(|\.replaceBody\s*\(/;
  const SHOWN = /dirtyDot\s*\)\s*\.toBeVisible\s*\(/;
  const GONE = /dirtyDot\s*\)\s*\.toHaveCount\s*\(\s*0\s*\)/;
  const DISK_POLL = /^(?:await\s+)?expect\s*\.\s*poll\s*\([\s\S]*\b(?:read|readFile)\s*\(/;
  const NEXT_ACTION = /\.click\s*\(|\.press\s*\(|\bwriteFile\s*\(|\bopenNote\s*\(/;
  for (const file of testFiles('e2e-native', (n) => /\.spec\.(?:ts|mts|js|mjs)$/.test(n))) {
    const { source, program } = parseFile(file);
    const lineOf = (node) => source.slice(0, node.start).split('\n').length;
    const hasBlock = (node) => node.type === 'BlockStatement' || Object.values(node).some((child) =>
      Array.isArray(child) ? child.some((item) => item?.type && hasBlock(item)) : child?.type && hasBlock(child));
    const walk = (node) => {
      if (node.type === 'BlockStatement' || node.type === 'Program') {
        let typed = false;
        let shown = false;
        let goneLine = 0;
        for (const statement of node.body) {
          const text = source.slice(statement.start, statement.end);
          if (DISK_POLL.test(text)) {
            if (goneLine && !excepted(file, 'vacuous-save-wait', String(goneLine))) {
              errors.push(`${file}:${goneLine} 点が出たあと、ディスクの中身（expect.poll）を待つ前に点が無いことを待っている（vacuous-save-wait、G-029）`);
            }
            shown = false;
            goneLine = 0;
            continue;
          }
          // ブロックを含む文（test・describe の登録、for・if）は中のブロックを自分の順で見る。ここでは葉の文だけを見る。
          if (hasBlock(statement)) continue;
          if (INPUT.test(text)) {
            typed = true;
            shown = false;
            goneLine = 0;
          }
          if (SHOWN.test(text)) {
            typed = false;
            shown = true;
            goneLine = 0;
          }
          if (GONE.test(text)) {
            if (typed && !excepted(file, 'vacuous-save-wait', String(lineOf(statement)))) {
              errors.push(`${file}:${lineOf(statement)} 入力のあと、点が出た（dirtyDot の toBeVisible）のを見る前に点が無いことを待っている（vacuous-save-wait、G-029）`);
            } else if (shown) {
              goneLine = lineOf(statement);
            }
            shown = false;
          } else if (goneLine && NEXT_ACTION.test(text)) {
            goneLine = 0;
          }
        }
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach((item) => { if (item?.type) walk(item); });
        else if (child?.type) walk(child);
      }
    };
    walk(program);
  }
}

exceptions.forEach((e, i) => {
  if (!e.why?.trim()) errors.push(`${EXCEPTIONS_FILE}: ${e.file} ${e.rule} ${e.target} に why（意図）が無い`);
  if (!usedExceptions.has(i)) errors.push(`${EXCEPTIONS_FILE}: ${e.file} ${e.rule} ${e.target} はもう使われていない（消す）`);
});

// 9. 通知の統一ルール（ADR-036 §3）
//   - alert / confirm / prompt 呼び出しを禁止する
//   - showToast(...) はオブジェクトリテラル 1 引数かつ静的文字列の urgency を必須とする
//   - direct_response_exception は固定 2 箇所の許可リスト（PrintSheet.tsx の notifyPdfDone・AppCommandPalette.tsx の showReadingTime）に限定する
//   - info_only / legacy_info_only の Toast は全面禁止とし、scripts/notification-exceptions.json は空配列 [] のまま維持する
//   - data_risk_supplement は固定 2 箇所の許可リスト（App.tsx の handleProblem・use-document-close.tsx の closeDocument）に限定する
//   - action_required（押せる actions なし）は catch 節・エラーハンドラ・前提ガード以外の通常完了経路に置かせない
//   - 許可一覧外ファイルでの role="alert" / role="status" / aria-live / <dialog> の新設を禁止する
{
  const NOTIFICATION_EXCEPTIONS_FILE = 'scripts/notification-exceptions.json';
  if (exists(NOTIFICATION_EXCEPTIONS_FILE)) {
    let parsed;
    try {
      parsed = JSON.parse(read(NOTIFICATION_EXCEPTIONS_FILE));
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed) || parsed.length > 0) {
      errors.push(`${NOTIFICATION_EXCEPTIONS_FILE}: 移行完了済みのため空配列 [] でなければならない（legacy_info_only / info_only 例外は再追加禁止。ADR-036 §3.2、G-003）`);
    }
  }

  const DIRECT_RESPONSE_ALLOWLIST = [
    // どちらも遅延読み込みのモジュールにある（Entry JS に置かない。#95）。
    { file: 'src/features/preview/PrintSheet.tsx', owner: 'notifyPdfDone' },
    { file: 'src/app/AppCommandPalette.tsx', owner: 'showReadingTime' },
  ];
  // 「知らせるだけ」の Toast を別の urgency で戻せないよう、バナーの補足も固定の許可リストにする（#107）。
  const DATA_RISK_ALLOWLIST = [
    { file: 'src/app/App.tsx', owner: 'handleProblem' },
    { file: 'src/features/shell/use-document-close.tsx', owner: 'closeDocument' },
  ];
  const usedAllowances = new Set();
  // 許可リストの各項目は 1 回だけ使える。
  const takeAllowance = (list, file, owner) => {
    const entry = list.find((e) => !usedAllowances.has(e) && e.file === file && e.owner === owner);
    if (entry) usedAllowances.add(entry);
    return entry != null;
  };

  const NOTIFICATION_UI_ALLOWLIST = new Set([
    'src/ui/components/Banner.tsx',
    'src/features/shell/use-document-close.tsx',
    'src/features/settings/SettingsModal.tsx',
    'src/features/editor/TableDialog.tsx',
    'src/features/search/FindBar.tsx',
    'src/features/search/SearchAllPanel.tsx',
    'src/features/shell/TopBar.tsx',
  ]);

  // 通知 UI の基盤ファイル以外で role="alert" を許す、要素単位の許可一覧（ADR-036 §2.2(B) のインラインエラー）。
  // ファイル全体を許可せず、静的な className が一致する要素だけに絞る。
  const INLINE_ERROR_ALLOWLIST = [
    { file: 'src/app/App.tsx', className: 'title-error' },
    { file: 'src/features/frontmatter/Metadata.tsx', className: 'metadata-error' },
  ];
  const isAllowedInlineError = (file, element) => {
    const cls = (element.attributes ?? []).find(
      (a) => a.type === 'JSXAttribute' && a.name?.type === 'JSXIdentifier' && a.name.name === 'className',
    );
    const value = staticStringOf(cls?.value);
    return INLINE_ERROR_ALLOWLIST.some((e) => e.file === file && e.className === value);
  };

  const ALLOWED_URGENCIES = new Set([
    'action_required',
    'data_risk_supplement',
    'direct_response_exception',
  ]);
  const BANNED_DIALOG_APIS = new Set(['alert', 'confirm', 'prompt']);
  const GLOBAL_DIALOG_RECEIVERS = new Set(['window', 'globalThis', 'self']);
  const ERROR_HANDLER_RE = /^on.*(?:Error|Fail|Reject)/i;
  const ERROR_IDENT_RE = /(?:error|err|fail|invalid|missing|notFound)/i;

  const staticStringOf = (node) =>
    node && (node.type === 'Literal' || node.type === 'StringLiteral') && typeof node.value === 'string'
      ? node.value
      : null;

  // 走査中のファイルの識別子 → 宣言。同じ名前でもスコープが違えば別の宣言として扱う。
  //   init: const の初期値か関数宣言（畳める値）。writes: その変数に入り得る値（初期値・代入・既定値）。
  let identScopes = new WeakMap();
  const bindingOf = (ident) => {
    for (let s = identScopes.get(ident); s; s = s.parent) if (s.names.has(ident.name)) return s.names.get(ident.name);
    return null;
  };
  const SCOPE_NODES = new Set([
    'Program', 'ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration', 'BlockStatement', 'StaticBlock',
    'ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement', 'CatchClause',
  ]);
  const analyzeScopes = (program) => {
    identScopes = new WeakMap();
    const writes = [];
    const declare = (scope, pattern, init = null) => {
      if (!pattern) return;
      if (pattern.type === 'Identifier') {
        if (!scope.names.has(pattern.name)) scope.names.set(pattern.name, { init, writes: [] });
      } else if (pattern.type === 'AssignmentPattern') declare(scope, pattern.left);
      else if (pattern.type === 'RestElement') declare(scope, pattern.argument);
      else if (pattern.type === 'TSParameterProperty') declare(scope, pattern.parameter);
      else if (pattern.type === 'ArrayPattern') pattern.elements.forEach((p) => declare(scope, p));
      else if (pattern.type === 'ObjectPattern') pattern.properties.forEach((p) => declare(scope, p.type === 'RestElement' ? p : p.value));
    };
    const visit = (node, outer) => {
      if (['FunctionDeclaration', 'ClassDeclaration', 'TSEnumDeclaration'].includes(node.type) && node.id) {
        declare(outer, node.id, node.type === 'FunctionDeclaration' ? node : null);
      }
      const isFunction = [...FUNCTIONS, 'FunctionDeclaration'].includes(node.type);
      const scope = SCOPE_NODES.has(node.type)
        ? { parent: outer, names: new Map(), holdsVar: isFunction || ['Program', 'StaticBlock'].includes(node.type) }
        : outer;
      if (isFunction) {
        node.params.forEach((p) => declare(scope, p));
        if (node.type === 'FunctionExpression') declare(scope, node.id);
      }
      if (node.type === 'CatchClause') declare(scope, node.param);
      if (node.type === 'ImportDeclaration') node.specifiers.forEach((s) => declare(scope, s.local));
      if (node.type === 'VariableDeclaration') {
        let target = scope;
        if (node.kind === 'var') while (!target.holdsVar) target = target.parent;
        for (const d of node.declarations) declare(target, d.id, node.kind === 'const' && d.id.type === 'Identifier' ? d.init : null);
      }
      if (node.type === 'Identifier') identScopes.set(node, scope);
      if (node.type === 'VariableDeclarator') writes.push([node.id, node.init]);
      if (node.type === 'AssignmentExpression' || node.type === 'AssignmentPattern') writes.push([node.left, node.right]);
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach((item) => { if (item?.type) visit(item, scope); });
        else if (child?.type) visit(child, scope);
      }
    };
    visit(program, null);
    for (const [target, value] of writes) {
      const t = unwrapExpr(target);
      if (t?.type === 'Identifier' && value) bindingOf(t)?.writes.push(value);
    }
  };

  // 文字列に畳める式（リテラル・連結・テンプレート・同じファイルの const）の値。決められなければ null。
  const foldString = (node, depth = 0) => {
    const n = unwrapExpr(node);
    if (!n || depth > 20) return null;
    const fold = (x) => foldString(x, depth + 1);
    if (n.type === 'Literal' || n.type === 'StringLiteral') return typeof n.value === 'string' ? n.value : null;
    if (n.type === 'Identifier') return fold(bindingOf(n)?.init);
    if (n.type === 'BinaryExpression' && n.operator === '+') {
      const [l, r] = [fold(n.left), fold(n.right)];
      return l != null && r != null ? l + r : null;
    }
    if (n.type === 'TemplateLiteral') {
      const parts = n.expressions.map(fold);
      if (parts.includes(null)) return null;
      return n.quasis.map((q, i) => q.value.cooked + (parts[i] ?? '')).join('');
    }
    return null;
  };

  // 押せる操作か。ラベルの無いもの・何もしない onClick は「actions あり」と数えない。
  const isEmptyHandler = (node, depth = 0) => {
    const n = unwrapExpr(node);
    if (!n || isNullishLiteral(n)) return true;
    // 同じファイルの const / 関数宣言（const noop = () => {}）は中身まで見る。
    if (n.type === 'Identifier') {
      const init = bindingOf(n)?.init;
      return init != null && depth < 20 && isEmptyHandler(init, depth + 1);
    }
    if (![...FUNCTIONS, 'FunctionDeclaration'].includes(n.type)) return false;
    const isNoValue = (x) => {
      const v = unwrapExpr(x);
      return !v || v.type === 'Literal' || isNullishLiteral(v) ||
        (v.type === 'UnaryExpression' && v.operator === 'void' && isNoValue(v.argument));
    };
    if (n.body.type !== 'BlockStatement') return isNoValue(n.body);
    return n.body.body.every((s) =>
      s.type === 'EmptyStatement' ||
      (s.type === 'ReturnStatement' && isNoValue(s.argument)) ||
      (s.type === 'ExpressionStatement' && isNoValue(s.expression)));
  };
  const isUsableAction = (node) => {
    const n = unwrapExpr(node);
    if (n?.type !== 'ObjectExpression') return false;
    const label = unwrapExpr(propOf(n, 'label'));
    if (!label || isNullishLiteral(label)) return false;
    const text = foldString(label);
    return !(text != null && text.trim() === '') && !isEmptyHandler(propOf(n, 'onClick'));
  };

  const enclosingOwnerName = (ancestors) => {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const a = ancestors[i];
      if (a.type === 'VariableDeclarator' && a.id?.type === 'Identifier') return a.id.name;
      if (a.type === 'FunctionDeclaration' && a.id?.type === 'Identifier') return a.id.name;
      if ((a.type === 'Property' || a.type === 'MethodDefinition') && keyName(a.key)) return keyName(a.key);
    }
    return null;
  };

  const containsErrorIdent = (node) => {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'Identifier' && ERROR_IDENT_RE.test(node.name)) return true;
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        if (child.some((item) => item?.type && containsErrorIdent(item))) return true;
      } else if (child?.type && containsErrorIdent(child)) return true;
    }
    return false;
  };

  const unwrapExpr = (node) => {
    let n = node;
    while (n) {
      if (['ParenthesizedExpression', 'ChainExpression', 'TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion'].includes(n.type)) {
        n = n.expression;
      } else if (n.type === 'SequenceExpression' && n.expressions?.length > 0) {
        n = n.expressions[n.expressions.length - 1];
      } else {
        break;
      }
    }
    return n;
  };
  const isNullishLiteral = (n) => {
    const u = unwrapExpr(n);
    return (u?.type === 'Literal' && (u.value === null || u.value === false)) ||
      (u?.type === 'Identifier' && u.name === 'undefined');
  };

  // 条件式が「真のとき失敗（エラーあり・前提欠け）」なら 'true'、「偽のとき失敗」なら 'false'、決められなければ null。
  // エラーらしい名前（error / err / fail …）は真で失敗、それ以外の値（target / workspace.snapshot …）は偽で前提欠けとみなす。
  // 比較・呼び出し・算術など向きを決められない式は null（＝通常完了経路として扱い、actions を求める）。
  const failurePolarity = (test) => {
    const t = unwrapExpr(test);
    if (!t) return null;
    const invert = (p) => (p === 'true' ? 'false' : p === 'false' ? 'true' : null);
    switch (t.type) {
      case 'Identifier':
        return ERROR_IDENT_RE.test(t.name) ? 'true' : 'false';
      case 'MemberExpression':
        return containsErrorIdent(t) ? 'true' : 'false';
      case 'UnaryExpression':
        return t.operator === '!' ? invert(failurePolarity(t.argument)) : null;
      case 'BinaryExpression': {
        const eq = t.operator === '===' || t.operator === '==';
        const ne = t.operator === '!==' || t.operator === '!=';
        if (eq || ne) {
          const other = isNullishLiteral(t.left) ? t.right : isNullishLiteral(t.right) ? t.left : null;
          if (other) {
            // x == null は「x が無い」。error == null だけは「エラーが無い」なので逆向き。
            const missing = containsErrorIdent(other) ? 'false' : 'true';
            return eq ? missing : invert(missing);
          }
          return eq && containsErrorIdent(t) ? 'true' : null;
        }
        if (t.operator === 'instanceof' && containsErrorIdent(t)) return 'true';
        return null;
      }
      case 'LogicalExpression': {
        const l = failurePolarity(t.left);
        const r = failurePolarity(t.right);
        if (t.operator === '&&') {
          if (l === 'true' || r === 'true') return 'true';
          return l === 'false' && r === 'false' ? 'false' : null;
        }
        if (t.operator === '||') {
          if (l === 'true' && r === 'true') return 'true';
          return l === 'false' || r === 'false' ? 'false' : null;
        }
        return null;
      }
      default:
        return null;
    }
  };

  // 計算したキー（deps["show" + "Toast"]）も畳んで名前にする。
  const memberName = (m) => (m.computed ? foldString(m.property) : m.property?.name);
  const propName = (p) => (p.computed ? foldString(p.key) : keyName(p.key));
  const isShowToastRef = (node) => {
    const u = unwrapExpr(node);
    return (u?.type === 'Identifier' && u.name === 'showToast') ||
      (u?.type === 'MemberExpression' && memberName(u) === 'showToast');
  };
  // showToast を引数で渡してよい関数。受け取る側の引数も showToast と名付けてあり、呼び出しを検査できる。
  // それ以外の関数には渡せない（受け取る側が別名の引数で呼んでも、ファイルをまたぐと検査が届かないため）。
  const PASS_TOAST_ALLOWLIST = [
    { file: 'src/app/App.tsx', callee: 'notifyPdfDone' },
    { file: 'src/app/App.tsx', callee: 'savePastedImage' },
    { file: 'src/app/App.tsx', callee: 'useDocumentClose' },
  ];
  const calleeName = (callee) => (callee?.type === 'MemberExpression' ? memberName(callee) : callee?.type === 'Identifier' ? callee.name : null);
  const EXPR_WRAPPERS = new Set(['ParenthesizedExpression', 'ChainExpression', 'TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion']);
  // 実行時に決まる名前で取り出した値か（deps[name]・cond ? deps[name] : x・それを入れた変数やその別名）。
  // showToast かどうかを静的に決められない。変数は参照が指す宣言ごとに追い、別のスコープの同名とは混ぜない。
  const isDynamicRef = (node, seen = new Set()) => {
    const n = unwrapExpr(node);
    const dynamic = (x) => isDynamicRef(x, seen);
    switch (n?.type) {
      case 'Identifier': {
        const binding = bindingOf(n);
        if (!binding || seen.has(binding)) return false;
        seen.add(binding);
        return binding.writes.some(dynamic);
      }
      case 'MemberExpression': return n.computed && memberName(n) == null;
      case 'ConditionalExpression': return dynamic(n.consequent) || dynamic(n.alternate);
      case 'LogicalExpression': return dynamic(n.left) || dynamic(n.right);
      case 'AssignmentExpression': return dynamic(n.right);
      case 'AwaitExpression': return dynamic(n.argument);
      default: return false;
    }
  };
  const isDynamicCallee = (node) => {
    const n = unwrapExpr(node);
    if (n?.type === 'MemberExpression' && ['call', 'apply', 'bind'].includes(memberName(n))) return isDynamicCallee(n.object);
    return isDynamicRef(n);
  };
  // showToast を値として置いてよい位置か。専用の検査（別名・配列・受け渡し）がある位置も true にして、重ねて報告しない。
  const isAllowedToastPosition = (node, ancestors) => {
    let i = ancestors.length - 1;
    let child = node;
    while (i >= 0 && EXPR_WRAPPERS.has(ancestors[i].type)) child = ancestors[i--];
    const host = ancestors[i];
    switch (host?.type) {
      case 'CallExpression':
      case 'ArrayExpression':
      case 'ArrayPattern':
      case 'RestElement':
      case 'AssignmentExpression':
      case 'AssignmentPattern':
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
      case 'FunctionDeclaration':
        // 関数では仮引数と名前だけ。本体の式（() => showToast）は戻り値で持ち出す形なので通さない。
        return host.body !== child;
      case 'MemberExpression':
        if (host.property === child && !host.computed) return true;
        return host.object === child && ['call', 'apply', 'bind'].includes(memberName(host));
      case 'VariableDeclarator':
        return host.id === child || host.id.type === 'Identifier';
      case 'Property':
      case 'MethodDefinition':
        return true;
      case 'PropertyDefinition':
        return host.value !== child || propName(host) === 'showToast';
      case 'JSXExpressionContainer':
        return ancestors[i - 1]?.type === 'JSXAttribute' && ancestors[i - 1].name?.name === 'showToast';
      case 'IfStatement':
      case 'ConditionalExpression':
        return host.test === child;
      case 'ImportSpecifier':
        return keyName(host.imported) === host.local.name;
      case 'ExportSpecifier':
        return keyName(host.local) === keyName(host.exported);
      case 'TSTypeQuery':
        return false;
      default:
        return host?.type.startsWith('TS') ?? false;
    }
  };
  const TOAST_MODULE = 'src/ui/components/Banner.tsx';
  const isToastModule = (node) => /(?:^|\/)Banner(?:\.tsx)?$/.test(foldString(node) ?? '');
  const REACT_HOOK_DEP_NAMES = new Set([
    'useCallback',
    'useEffect',
    'useMemo',
    'useLayoutEffect',
    'useInsertionEffect',
    'useImperativeHandle',
  ]);
  const isReactDepsArray = (arrayNode, arrayParent) => {
    if (arrayParent?.type !== 'CallExpression') return false;
    const c = unwrapExpr(arrayParent.callee);
    const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' ? memberName(c) : null;
    if (!name || !REACT_HOOK_DEP_NAMES.has(name)) return false;
    const depIdx = name === 'useImperativeHandle' ? 2 : 1;
    return arrayParent.arguments[depIdx] === arrayNode;
  };

  const branchTerminates = (node) => {
    if (!node) return false;
    if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement') return true;
    if (node.type === 'BlockStatement') {
      return node.body.some((stmt) => stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement');
    }
    return false;
  };

  // 同じブロックで先に `if (!error) return;` のようなエラー無しの早期 return を通った後か。
  // `if (error) return;` の後は成功経路なので含めない。エラーらしい名前を含む条件に限る。
  const afterErrorGuard = (block, stmt) => {
    const idx = block.body.indexOf(stmt);
    return block.body.slice(0, Math.max(idx, 0)).some(
      (s) =>
        s.type === 'IfStatement' &&
        !s.alternate &&
        branchTerminates(s.consequent) &&
        containsErrorIdent(s.test) &&
        failurePolarity(s.test) === 'false',
    );
  };

  const isErrorOrGuardContext = (ancestors) => {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const a = ancestors[i];
      const child = ancestors[i + 1];
      if (a.type === 'CatchClause' && child === a.body) return true;
      if (a.type === 'JSXAttribute' && typeof a.name?.name === 'string' && ERROR_HANDLER_RE.test(a.name.name)) {
        return true;
      }
      if (a.type === 'CallExpression' && a.arguments.includes(child)) {
        // .catch(...) / onError(...) の「引数」に渡した関数だけ。callee 側（(async () => …)().catch()）は含めない。
        const prop = a.callee.type === 'MemberExpression'
          ? (a.callee.computed ? keyName(a.callee.property) : a.callee.property?.name)
          : (a.callee.type === 'Identifier' ? a.callee.name : null);
        if (prop === 'catch' || (prop && ERROR_HANDLER_RE.test(prop))) return true;
      }
      if (a.type === 'IfStatement') {
        // then 節は条件が真で失敗のとき、else 節は条件が偽で失敗のときだけ。else 節を無条件には認めない。
        if (child === a.consequent && failurePolarity(a.test) === 'true') return true;
        if (child === a.alternate && failurePolarity(a.test) === 'false') return true;
      }
      if (a.type === 'ConditionalExpression') {
        if (child === a.consequent && failurePolarity(a.test) === 'true') return true;
        if (child === a.alternate && failurePolarity(a.test) === 'false') return true;
      }
      if (a.type === 'BlockStatement' && child && afterErrorGuard(a, child)) return true;
      if (FUNCTIONS.includes(a.type) || a.type === 'FunctionDeclaration') {
        // コールバック引数や JSX 属性へ直接渡された関数（.catch(...) / onError={...} / onDropRejected(...)）だけ親を 1 段見る。
        const parent = ancestors[i - 1];
        const attachedToCallback =
          (parent?.type === 'CallExpression' && parent.arguments.includes(a)) ||
          parent?.type === 'JSXExpressionContainer';
        if (!attachedToCallback) return false;
      }
    }
    return false;
  };

  const hasAlertOrStatusRole = (node) => {
    if (!node) return null;
    const direct = staticStringOf(node);
    if (direct === 'alert' || direct === 'status') return direct;
    if (node.type === 'JSXExpressionContainer') {
      const inner = staticStringOf(node.expression);
      if (inner === 'alert' || inner === 'status') return inner;
      let found = null;
      const scan = (n) => {
        if (!n || typeof n !== 'object' || found) return;
        const s = staticStringOf(n);
        if (s === 'alert' || s === 'status') { found = s; return; }
        for (const child of Object.values(n)) {
          if (Array.isArray(child)) child.forEach((item) => { if (item?.type) scan(item); });
          else if (child?.type) scan(child);
        }
      };
      scan(node.expression);
      return found;
    }
    return null;
  };

  for (const file of testFiles('src', (n) => /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n))) {
    const { source, program } = parseFile(file);
    const lineOf = (node) => source.slice(0, node.start).split('\n').length;
    analyzeScopes(program);
    let toastElements = 0;

    const walk = (node, ancestors) => {
      if (node.type === 'CallExpression') {
        // 1) alert / confirm / prompt 禁止
        let bannedApi = null;
        if (node.callee.type === 'Identifier' && BANNED_DIALOG_APIS.has(node.callee.name)) {
          bannedApi = node.callee.name;
        } else if (
          node.callee.type === 'MemberExpression' &&
          node.callee.object.type === 'Identifier' &&
          GLOBAL_DIALOG_RECEIVERS.has(node.callee.object.name)
        ) {
          const prop = node.callee.computed ? keyName(node.callee.property) : node.callee.property?.name;
          if (prop && BANNED_DIALOG_APIS.has(prop)) bannedApi = `${node.callee.object.name}.${prop}`;
        }
        if (bannedApi) {
          errors.push(`${file}:${lineOf(node)} ${bannedApi}(): ブラウザ標準ダイアログは禁止（ADR-036 §3.2、G-003）`);
        }

        // 2) showToast(...) 呼び出しの静的検証（非 null 表明・括弧・型アサーション等も剥がして検査する）
        const isShowToast = isShowToastRef(node.callee);

        // 計算した名前・条件式などで呼び先を決められない形でも、urgency 付きの通知は直接 showToast に書かせる。
        if (!isShowToast && node.arguments.some((a) => unwrapExpr(a)?.type === 'ObjectExpression' && propOf(unwrapExpr(a), 'urgency'))) {
          errors.push(`${file}:${lineOf(node)} showToast: urgency 付きの通知は showToast({ ... }) と直接書く（ADR-036 §3.2、G-003）`);
        }
        if (isShowToast) {
          const [arg, ...rest] = node.arguments;
          if (rest.length > 0 || arg?.type !== 'ObjectExpression') {
            errors.push(`${file}:${lineOf(node)} showToast: 静的オブジェクトリテラル 1 引数で urgency を明示する（ADR-036 §3.2、G-003）`);
          } else if (arg.properties.some((p) => p.type === 'SpreadElement')) {
            errors.push(`${file}:${lineOf(node)} showToast: スプレッドで urgency や引数を隠せない（ADR-036 §3.2、G-003）`);
          } else {
            const urgencyNode = propOf(arg, 'urgency');
            const urgency = staticStringOf(urgencyNode);
            if (urgency === 'legacy_info_only' || urgency === 'info_only') {
              errors.push(`${file}:${lineOf(node)} showToast: 知らせるだけ（${urgency}）の Toast は禁止（移行完了済み。ADR-036 §3.2、G-003）`);
            } else if (!urgency || !ALLOWED_URGENCIES.has(urgency)) {
              errors.push(`${file}:${lineOf(node)} showToast: urgency は許可された静的文字列リテラルで書く（ADR-036 §3.2、G-003）`);
            } else if (urgency === 'direct_response_exception') {
              const owner = enclosingOwnerName(ancestors);
              if (!takeAllowance(DIRECT_RESPONSE_ALLOWLIST, file, owner)) {
                errors.push(`${file}:${lineOf(node)} showToast: direct_response_exception は許可された固定 2 箇所のみ（${owner ?? '<無名>'} は未許可。ADR-036 §3.2、G-003）`);
              }
            } else if (urgency === 'data_risk_supplement') {
              const owner = enclosingOwnerName(ancestors);
              if (!takeAllowance(DATA_RISK_ALLOWLIST, file, owner)) {
                errors.push(`${file}:${lineOf(node)} showToast: data_risk_supplement は許可された固定 2 箇所のみ（${owner ?? '<無名>'} は未許可。ADR-036 §3.2、G-003）`);
              }
            } else if (urgency === 'action_required') {
              const actionsNode = propOf(arg, 'actions');
              const hasActions =
                actionsNode?.type === 'ArrayExpression' && actionsNode.elements.length > 0 &&
                actionsNode.elements.every(isUsableAction);
              if (!hasActions && !isErrorOrGuardContext(ancestors)) {
                errors.push(`${file}:${lineOf(node)} showToast: 押せる actions の無い action_required を通常完了経路に置けない（ADR-036 §3.2、G-003）`);
              }
            }
          }
        }
      }

      // 3) 別製通知 UI（role="alert" / role="status" / aria-live / <dialog>）の無断新設禁止
      if (node.type === 'JSXOpeningElement' && !NOTIFICATION_UI_ALLOWLIST.has(file)) {
        if (node.name?.type === 'JSXIdentifier' && node.name.name === 'dialog') {
          errors.push(`${file}:${lineOf(node)} <dialog>: 許可一覧外のファイルで通知・ダイアログ UI を新設できない（ADR-036 §3.2、G-003）`);
        }
        for (const attr of node.attributes ?? []) {
          if (attr.type !== 'JSXAttribute' || attr.name?.type !== 'JSXIdentifier') continue;
          if (attr.name.name === 'aria-live') {
            errors.push(`${file}:${lineOf(attr)} aria-live: 許可一覧外のファイルでライブリージョンを新設できない（ADR-036 §3.2、G-003）`);
          }
          if (attr.name.name === 'role') {
            const role = hasAlertOrStatusRole(attr.value);
            if (role && !(role === 'alert' && isAllowedInlineError(file, node))) {
              errors.push(`${file}:${lineOf(attr)} role="${role}": 許可一覧外のファイルで通知ロールを新設できない（ADR-036 §3.2、G-003）`);
            }
          }
        }
      }

      // 4) showToast の別名・setToast の直呼びで 2) の静的検証をすり抜けない
      const parent = ancestors[ancestors.length - 1];
      if (node.type === 'CallExpression') {
        const callee = unwrapExpr(node.callee);
        if (
          callee?.type === 'MemberExpression' &&
          isShowToastRef(callee.object) &&
          ['call', 'apply', 'bind'].includes(memberName(callee))
        ) {
          errors.push(`${file}:${lineOf(node)} showToast.${memberName(callee)}: 別名で呼ばず showToast({ ... }) と直接書く（ADR-036 §3.2、G-003）`);
        }
        // Reflect.apply(deps.showToast, …)・fn.call.call(showToast, …)・.then(showToast)・send(showToast, request) など。
        const passesToast = node.arguments.some((a) => isShowToastRef(a.type === 'SpreadElement' ? a.argument : a));
        if (passesToast && !PASS_TOAST_ALLOWLIST.some((e) => e.file === file && e.callee === calleeName(callee))) {
          errors.push(`${file}:${lineOf(node)} showToast: メソッドや Reflect へ渡して間接に呼べない（渡せるのは許可した関数だけ。ADR-036 §3.2、G-003）`);
        }
        // 実行時に組み立てた名前で取り出した関数は、引数も変数だと通知かどうか分からない。呼び先は静的な名前で書く。
        if (isDynamicCallee(node.callee)) {
          errors.push(`${file}:${lineOf(node)} 実行時に決まる名前で取り出した関数を呼べない（showToast かどうかを検査できない。obj.name(...) と書く。ADR-036 §3.2、G-003）`);
        }
        // Reflect.get(deps, "showToast") のように名前を文字列で渡して取り出す形。
        if (node.arguments.some((a) => foldString(a) === 'showToast')) {
          errors.push(`${file}:${lineOf(node)} showToast: 名前を文字列で渡して取り出せない（ADR-036 §3.2、G-003）`);
        }
        if (callee?.type === 'Identifier' && callee.name === 'setToast') {
          const [arg] = node.arguments;
          const closes = node.arguments.length === 1 && unwrapExpr(arg)?.type === 'Literal' && unwrapExpr(arg).value === null;
          const inShowToast = file === 'src/app/App.tsx' && enclosingOwnerName(ancestors) === 'showToast';
          if (!closes && !inShowToast) {
            errors.push(`${file}:${lineOf(node)} setToast: トーストは showToast({ urgency, ... }) 経由で出す（直呼びは showToast の定義と setToast(null) だけ。ADR-036 §3.2、G-003）`);
          }
        }
      }
      // Reflect そのもの・globalThis.Reflect・const { Reflect: r } = globalThis のどれも使わせない。
      const isPlainName = ['MemberExpression', 'Property'].includes(parent?.type) && !parent.computed && (parent.property ?? parent.key) === node;
      if ((node.type === 'Identifier' && node.name === 'Reflect' && !isPlainName) ||
        (node.type === 'MemberExpression' && memberName(node) === 'Reflect') ||
        (node.type === 'ObjectPattern' && node.properties.some((p) => p.type === 'Property' && propName(p) === 'Reflect'))) {
        errors.push(`${file}:${lineOf(node)} Reflect: 名前や呼び先を隠せるので使えない（ADR-036 §3.2、G-003）`);
      }
      if (node.type === 'ObjectPattern' && node.properties.some((p) => p.type === 'Property' && p.computed && propName(p) == null)) {
        errors.push(`${file}:${lineOf(node)} 実行時に決まる名前で分割代入できない（showToast かどうかを検査できない。ADR-036 §3.2、G-003）`);
      }
      // showToast を値として置ける位置を絞る（戻り値・条件式・別名の JSX 属性やフィールド・new の引数などで持ち出させない）。
      if (((node.type === 'Identifier' && node.name === 'showToast') || (node.type === 'MemberExpression' && memberName(node) === 'showToast')) &&
        !isAllowedToastPosition(node, ancestors)) {
        errors.push(`${file}:${lineOf(node)} showToast: 値として持ち出せない（呼び出し・同じ名前での受け渡しだけ。ADR-036 §3.2、G-003）`);
      }
      // Toast の型と部品: 別名の関数型や、setToast 以外の名前の state・2 つ目の <Toast> で検査の外に出さない。
      if (file !== TOAST_MODULE) {
        const ref = node.type === 'TSTypeReference' && node.typeName?.type === 'Identifier' ? node.typeName.name : null;
        if (ref === 'ShowToast') {
          const owner = parent?.type === 'TSTypeAnnotation' ? ancestors[ancestors.length - 2] : null;
          // Identifier の別名は下の検査が報告する。
          if (!(owner?.type === 'Identifier' || (['TSPropertySignature', 'PropertyDefinition'].includes(owner?.type) && keyName(owner.key) === 'showToast'))) {
            errors.push(`${file}:${lineOf(node)} ShowToast: 型は showToast という名前の変数・引数・プロパティに直接付ける（ADR-036 §3.2、G-003）`);
          }
        }
        if (ref === 'ToastState') {
          const at = ancestors.findLastIndex((a) => a.type === 'CallExpression' && calleeName(unwrapExpr(a.callee)) === 'useState');
          const decl = ancestors[at - 1];
          if (!(decl?.type === 'VariableDeclarator' && decl.id.type === 'ArrayPattern' && decl.id.elements[1]?.name === 'setToast')) {
            errors.push(`${file}:${lineOf(node)} ToastState: const [toast, setToast] = useState<...>() 以外で使えない（ADR-036 §3.2、G-003）`);
          }
        }
        if (node.type === 'ImportSpecifier' && ['Toast', 'ToastState', 'ToastRequest', 'ToastUrgency', 'ShowToast'].includes(keyName(node.imported))) {
          const name = keyName(node.imported);
          if (node.local.name !== name || !(name === 'ShowToast' || (file === 'src/app/App.tsx' && ['Toast', 'ToastState'].includes(name)))) {
            errors.push(`${file}:${lineOf(node)} ${name}: 別名や許可外のファイルで読み込めない（通知は showToast({ ... }) で出す。ADR-036 §3.2、G-003）`);
          }
        }
        const wholeModule =
          (node.type === 'ImportDeclaration' && node.specifiers.some((s) => s.type === 'ImportNamespaceSpecifier')) ||
          ['ImportExpression', 'ExportAllDeclaration', 'ExportNamedDeclaration', 'TSImportType'].includes(node.type);
        if (wholeModule && node.source && isToastModule(node.source)) {
          errors.push(`${file}:${lineOf(node)} Banner.tsx をまとめて読み込む・再公開する形は使えない（Toast の持ち出しを検査できない。ADR-036 §3.2、G-003）`);
        }
        // <Toast> は App の return の JSX に 1 つだけ（U-026 の同時表示 1 件）。部品を値として持ち出すと数えられない。
        if (node.type === 'Identifier' && node.name === 'Toast' && parent?.type !== 'ImportSpecifier' && !isPlainName) {
          errors.push(`${file}:${lineOf(node)} Toast: 部品を値として持ち出せない（<Toast> は App の描画の 1 か所だけ。ADR-036 §3.2、G-003）`);
        }
        if (node.type === 'JSXOpeningElement' && node.name?.name === 'Toast') {
          let at = ancestors.length - 1;
          while (['JSXElement', 'JSXFragment', 'ParenthesizedExpression'].includes(ancestors[at]?.type)) at--;
          const owner = ancestors[at - 2];
          const inAppReturn = file === 'src/app/App.tsx' && ancestors[at]?.type === 'ReturnStatement' &&
            owner?.type === 'FunctionDeclaration' && owner.id?.name === 'App';
          if (!inAppReturn || ++toastElements > 1) {
            errors.push(`${file}:${lineOf(node)} <Toast>: 描画は App の return の JSX に直接 1 つだけ（同時表示は 1 件。U-026、G-003）`);
          }
          const value = node.attributes.find((a) => a.name?.name === 'toast')?.value?.expression;
          if (node.attributes.some((a) => a.type !== 'JSXAttribute') || value?.type !== 'Identifier' || value.name !== 'toast') {
            errors.push(`${file}:${lineOf(node)} <Toast>: toast={toast}（setToast と対の state）だけを渡す（ADR-036 §3.2、G-003）`);
          }
        }
      }
      if (node.type === 'Identifier' && node.name === 'setToast') {
        const allowed =
          (parent?.type === 'CallExpression' && parent.callee === node) ||
          parent?.type === 'ArrayPattern' ||
          (parent?.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand);
        if (!allowed) {
          errors.push(`${file}:${lineOf(node)} setToast: 別名や引数で持ち出せない（ADR-036 §3.2、G-003）`);
        }
      }
      if (node.type === 'Identifier' && node.name !== 'showToast') {
        const ann = node.typeAnnotation?.typeAnnotation;
        if (ann?.type === 'TSTypeReference' && ann.typeName?.type === 'Identifier' && ann.typeName.name === 'ShowToast') {
          errors.push(`${file}:${lineOf(node)} ${node.name}: ShowToast 型の変数・引数は showToast と名付ける（別名だと 2) の検証が効かない。ADR-036 §3.2、G-003）`);
        }
      }
      if (node.type === 'VariableDeclarator') {
        if (node.id?.type === 'Identifier' && node.id.name !== 'showToast' && isShowToastRef(node.init)) {
          errors.push(`${file}:${lineOf(node)} ${node.id.name}: showToast の別名を作れない（ADR-036 §3.2、G-003）`);
        }
      }
      if (node.type === 'ObjectPattern') {
        for (const p of node.properties ?? []) {
          if (p.type !== 'Property' || propName(p) !== 'showToast') continue;
          const value = p.value?.type === 'AssignmentPattern' ? p.value.left : p.value;
          if (!(value?.type === 'Identifier' && value.name === 'showToast')) {
            errors.push(`${file}:${lineOf(p)} showToast: 分割代入で別名にできない（ADR-036 §3.2、G-003）`);
          }
        }
      }
      if (node.type === 'AssignmentExpression' && isShowToastRef(node.right) &&
        !(node.left?.type === 'Identifier' && node.left.name === 'showToast')) {
        errors.push(`${file}:${lineOf(node)} showToast: 別の変数・プロパティへ代入して別名にできない（ADR-036 §3.2、G-003）`);
      }
      if (node.type === 'Property' && parent?.type === 'ObjectExpression' && isShowToastRef(node.value) &&
        propName(node) !== 'showToast') {
        errors.push(`${file}:${lineOf(node)} showToast: 別のキー名のプロパティに入れて別名にできない（ADR-036 §3.2、G-003）`);
      }
      if (node.type === 'ArrayExpression' && !isReactDepsArray(node, parent) &&
        (node.elements ?? []).some((el) => el && isShowToastRef(el.type === 'SpreadElement' ? el.argument : el))) {
        errors.push(`${file}:${lineOf(node)} showToast: 配列へ入れて別名や間接呼び出しにできない（React Hook の依存配列のみ許可。ADR-036 §3.2、G-003）`);
      }
      if (node.type === 'AssignmentPattern' && isShowToastRef(node.right) &&
        !(node.left?.type === 'Identifier' && node.left.name === 'showToast')) {
        errors.push(`${file}:${lineOf(node)} showToast: デフォルト値で別名にできない（ADR-036 §3.2、G-003）`);
      }

      // 5) スプレッド属性（{...{ role: "alert" }}）や変数経由のオブジェクトで 3) をすり抜けない
      if (node.type === 'Property' && parent?.type === 'ObjectExpression' && !NOTIFICATION_UI_ALLOWLIST.has(file)) {
        const key = keyName(node.key);
        if (key === 'aria-live') {
          errors.push(`${file}:${lineOf(node)} aria-live: 許可一覧外のファイルでライブリージョンを新設できない（スプレッド・オブジェクト経由も含む。ADR-036 §3.2、G-003）`);
        }
        if (key === 'role') {
          const role = hasAlertOrStatusRole({ type: 'JSXExpressionContainer', expression: node.value });
          if (role) {
            errors.push(`${file}:${lineOf(node)} role="${role}": 許可一覧外のファイルで通知ロールを新設できない（スプレッド・オブジェクト経由も含む。ADR-036 §3.2、G-003）`);
          }
        }
      }

      const next = [...ancestors, node];
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach((item) => { if (item?.type) walk(item, next); });
        else if (child?.type) walk(child, next);
      }
    };
    walk(program, []);
  }
}

// 10. ブラウザ E2E の決定論性と差分計算の Worker 退避（G-005、AC-T-13）
//   - e2e/ では壁時計・固定時間タイマー（waitForTimeout / performance.now / Date.now / setInterval / setTimeout）を禁じる
//   - 約 2 秒で消える静かな通知（srStatus / statusCue）は、同じテストで先に時計を止めてから確かめる（#107）
//   - toHaveCount の timeout を延ばして、消えるのを実時間で待たない
//   - src/ の本体コード（*.test.ts(x) を除く）は、重い差分関数（computeConflictDiff / buildCompareModel / runCompareJob）を
//     定義元と compare-worker.ts 以外から直接 import / 呼び出しできない
//   - CompareView がある間は compute-compare.ts が compare-worker.ts を module Worker で起動する
{
  const GLOBAL_TIMER_RECEIVERS = new Set(['window', 'globalThis', 'self']);
  const BANNED_TIMERS = new Set(['setInterval', 'setTimeout']);
  const isTestCall = (node) =>
    (node.callee.type === 'Identifier' && ['test', 'it'].includes(node.callee.name)) && node.arguments.length > 1;
  for (const file of testFiles('e2e', (n) => /\.ts$/.test(n))) {
    const { source, program } = parseFile(file);
    const lineOf = (node) => source.slice(0, node.start).split('\n').length;
    // いま見ている test(...) の中で時計を止めた位置。test の外（共通の関数など）は null。
    let test = null;
    const walk = (node) => {
      if (node.type === 'CallExpression' && !test && isTestCall(node)) {
        test = { paused: false };
        node.arguments.forEach(walk);
        test = null;
        return;
      }
      const transient =
        (node.type === 'MemberExpression' && ['srStatus', 'statusCue'].includes(node.computed ? keyName(node.property) : node.property?.name)) ||
        (node.type === 'Literal' && typeof node.value === 'string' && /\.status-cue|\.sr-only\[role=/.test(node.value));
      if (transient && file !== 'e2e/fixtures.ts' && !test?.paused) {
        errors.push(`${file}:${lineOf(node)} 約 2 秒で消える通知は、同じテストで先に pauseClock(page) で時計を止めてから確かめる（G-005）`);
      }
      if (node.type === 'CallExpression') {
        const c = node.callee;
        const called = c.type === 'MemberExpression' ? (c.computed ? keyName(c.property) : c.property?.name) : c.name;
        if (test && (called === 'pauseClock' || called === 'pauseAt')) test.paused = true;
        // 消えるのを実時間で待つのは、待つ秒数を足しても時計に頼る形なので runFor で進める。
        if (called === 'toHaveCount' && node.arguments[1]?.type === 'ObjectExpression' && propOf(node.arguments[1], 'timeout')) {
          errors.push(`${file}:${lineOf(node)} toHaveCount の timeout で消えるのを実時間で待たない（page.clock.runFor で進める。G-005）`);
        }
        let hit = null;
        if (c.type === 'Identifier' && BANNED_TIMERS.has(c.name)) {
          hit = `${c.name}()`;
        } else if (c.type === 'MemberExpression') {
          const prop = c.computed ? keyName(c.property) : c.property?.name;
          if (prop === 'waitForTimeout') {
            hit = 'waitForTimeout()';
          } else if (c.object.type === 'Identifier' && GLOBAL_TIMER_RECEIVERS.has(c.object.name) && prop && BANNED_TIMERS.has(prop)) {
            hit = `${c.object.name}.${prop}()`;
          } else if (c.object.type === 'Identifier' && (c.object.name === 'performance' || c.object.name === 'Date') && prop === 'now') {
            hit = `${c.object.name}.now()`;
          }
        }
        if (hit) {
          errors.push(`${file}:${lineOf(node)} ${hit}: ブラウザ E2E で壁時計や固定タイマーに依存しない（Playwright の clock または因果順序で検証する。G-005）`);
        }
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach((item) => { if (item?.type) walk(item); });
        else if (child?.type) walk(child);
      }
    };
    walk(program);
  }

  const HEAVY_DIFF_FNS = new Set(['computeConflictDiff', 'buildCompareModel', 'runCompareJob']);
  // Worker が使えないときのフォールバックだけは、compute-compare.ts から runCompareJob を呼べる。
  const isFallback = (file, name) => file === 'src/features/compare/compute-compare.ts' && name === 'runCompareJob';
  const HEAVY_DIFF_ALLOWED = new Set([
    'src/domain/document/conflict-diff.ts',
    'src/domain/document/compare-view.ts',
    'src/features/compare/compare-worker.ts',
  ]);
  for (const file of testFiles('src', (n) => /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n))) {
    if (HEAVY_DIFF_ALLOWED.has(file)) continue;
    const { source, program } = parseFile(file);
    const lineOf = (node) => source.slice(0, node.start).split('\n').length;
    const walk = (node) => {
      if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
        for (const spec of node.specifiers ?? []) {
          if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
            const imported = keyName(spec.imported);
            if (imported && HEAVY_DIFF_FNS.has(imported) && !isFallback(file, imported)) {
              errors.push(`${file}:${lineOf(spec)} ${imported}: 重い差分計算は compare-worker.ts 経由（Worker）で実行し、メインスレッドから直接 import しない（AC-T-13、G-005）`);
            }
          }
        }
      }
      if (node.type === 'CallExpression') {
        const c = node.callee;
        const name =
          c.type === 'Identifier'
            ? c.name
            : c.type === 'MemberExpression'
              ? (c.computed ? keyName(c.property) : c.property?.name)
              : null;
        if (name && HEAVY_DIFF_FNS.has(name) && !isFallback(file, name)) {
          errors.push(`${file}:${lineOf(node)} ${name}(): 重い差分計算は compare-worker.ts 経由（Worker）で実行し、メインスレッドから直接呼ばない（AC-T-13、G-005）`);
        }
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach((item) => { if (item?.type) walk(item); });
        else if (child?.type) walk(child);
      }
    };
    walk(program);
  }

  const COMPARE_VIEW = 'src/features/compare/CompareView.tsx';
  const COMPUTE_COMPARE = 'src/features/compare/compute-compare.ts';
  if (exists(COMPARE_VIEW) || exists(COMPUTE_COMPARE)) {
    if (!exists(COMPUTE_COMPARE)) {
      errors.push(`${COMPUTE_COMPARE} が無い（差分計算を Worker へ逃がす経路が消えた。AC-T-13、G-005）`);
    } else {
      const { source, program } = parseFile(COMPUTE_COMPARE);
      let hasCompareWorker = false;
      const walk = (node) => {
        if (node.type === 'NewExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'Worker') {
          const [urlArg, optArg] = node.arguments ?? [];
          const urlSlice = urlArg ? source.slice(urlArg.start, urlArg.end) : '';
          const typeVal = optArg?.type === 'ObjectExpression' ? propOf(optArg, 'type') : null;
          const isModule = typeVal && (typeVal.type === 'Literal' || typeVal.type === 'StringLiteral') && typeVal.value === 'module';
          if (urlSlice.includes('compare-worker.ts') && isModule) hasCompareWorker = true;
        }
        for (const child of Object.values(node)) {
          if (Array.isArray(child)) child.forEach((item) => { if (item?.type) walk(item); });
          else if (child?.type) walk(child);
        }
      };
      walk(program);
      if (!hasCompareWorker) {
        errors.push(`${COMPUTE_COMPARE}: compare-worker.ts を type: "module" の Worker で起動していない（AC-T-13、G-005）`);
      }
    }
  }
}

if (errors.length) {
  console.error('drift check failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log(`drift check ok (version ${Object.values(versions)[0]}, node ${nvmrc}, ${seen.size / 2} ADRs, ${guardIds.size} guards, ${acIds.size} acceptance criteria, ${orgIds.size} org issues, ${ideaCount} ideas, ${memberCount} members, ${knowledgeCount} knowledge notes)`);
