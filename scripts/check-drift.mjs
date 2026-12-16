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
//      各項目の必須欄・ID の重複・状態・日付、PR テンプレートの「引き継ぎメモ」欄と 4 つの記入項目
// 第 1 引数でリポジトリのルートを差し替えられる（テスト用）。

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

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
const versions = {
  'README.md': read('README.md').match(/（v(\d+\.\d+\.\d+)）/)?.[1],
  'package.json': JSON.parse(read('package.json')).version,
  'package-lock.json': JSON.parse(read('package-lock.json')).version,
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
const workflowJobs = (wf) => {
  const body = read(`.github/workflows/${wf}`).split(/^jobs:\s*$/m)[1] ?? '';
  return [...body.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
};
const npmScripts = JSON.parse(read('package.json')).scripts ?? {};
const exists = (rel) => existsSync(join(root, rel));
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
    else if (!read(m[1]).includes(m[2])) bad(`に「${m[2]}」が見つからない（リネームされた？）`);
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
for (const wf of readdirSync(join(root, '.github/workflows'))) {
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
}

if (errors.length) {
  console.error('drift check failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log(`drift check ok (version ${Object.values(versions)[0]}, node ${nvmrc}, ${seen.size / 2} ADRs, ${guardIds.size} guards, ${acIds.size} acceptance criteria, ${orgIds.size} org issues)`);
