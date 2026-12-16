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
//   6. テストの無効化と CI・リリースの必須ステップの欠落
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
const testTitles = new Map();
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

// 6. コメントや文字列中の例を拾わず、it.each(...) や test.describe.only もたどる。
function inspectTests(file) {
  if (testTitles.has(file)) return testTitles.get(file);
  const source = read(file);
  const { program, errors: syntaxErrors } = parseSync(file, source);
  for (const e of syntaxErrors) errors.push(`${file}: ${e.message}`);
  const titles = [];
  function inspectCall(call) {
    const parts = [];
    let node = call.callee;
    while (node.type === 'MemberExpression' || node.type === 'CallExpression') {
      if (node.type === 'CallExpression') node = node.callee;
      else {
        parts.unshift(node.computed ? node.property.value : node.property.name);
        node = node.object;
      }
    }
    if (node.type !== 'Identifier' || !['it', 'test', 'describe', 'suite'].includes(node.name)) return;
    const name = [node.name, ...parts].join('.');
    const fail = (reason) => errors.push(`${file}:${source.slice(0, call.start).split('\n').length} ${name}: ${reason}`);
    if (parts.some((p) => ['skip', 'only', 'todo', 'fixme', 'skipIf', 'runIf'].includes(p))) {
      fail('テストが無効または限定されている');
      return;
    }
    if (parts.some((p) => !['describe', 'serial', 'parallel', 'concurrent', 'sequential', 'each', 'for'].includes(p))) return;
    if (call.callee.type === 'MemberExpression' && ['each', 'for'].includes(parts.at(-1))) return;
    const [title, ...args] = call.arguments;
    if (args.length === 0 || (args.length === 1 && args[0].type === 'ObjectExpression')) {
      fail('本体が無い');
      return;
    }
    if (typeof title?.value === 'string') titles.push(title.value);
    else if (title?.type === 'TemplateLiteral') titles.push(...title.quasis.map((q) => q.value.cooked ?? ''));
    const callback = args.find((arg) => ['ArrowFunctionExpression', 'FunctionExpression'].includes(arg.type));
    if (callback?.body.type === 'BlockStatement' && callback.body.body.every((s) => s.type === 'EmptyStatement')) {
      fail('空本体');
    }
  }
  function visit(node) {
    if (node.type === 'CallExpression') inspectCall(node);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach((item) => { if (item?.type) visit(item); });
      else if (child?.type) visit(child);
    }
  }
  visit(program);
  testTitles.set(file, titles);
  return titles;
}

for (const f of testFiles('src-tauri/src', (n) => n.endsWith('.rs'))) {
  const source = read(f).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  if (/^\s*#\[ignore\b/m.test(source)) errors.push(`${f}: #[ignore] でテストが無効`);
  for (const m of source.matchAll(/#\[test\]\s*(?:#\[[^\]]+\]\s*)*fn\s+(\w+)\s*\(\s*\)\s*\{[\s;]*\}/g)) {
    errors.push(`${f}: fn ${m[1]} は空本体`);
  }
}

// 同じコマンドが別の job・コメント・echo 内にあっても代用できない。release は版確定後に順に通す。
const frontend = ['npm run check', 'npm run lint', 'npm run check:drift', 'npm run build', 'npm run check:bundle'];
const rust = ['cargo test --locked', 'cargo clippy --locked --all-targets -- -D warnings'];
const web = ['npx playwright install chromium', 'npm run e2e'];
const native = ['npm run e2e:native:build', 'npm run e2e:native'];
const release = [
  'npm ci', 'node scripts/bump-version.mjs "$VERSION_SPEC"',
  ...frontend, ...rust, ...web, ...native, 'npm run tauri:build',
];
for (const command of ['npm run typecheck', 'npm run test', ...release]) {
  const script = command.match(/^npm run (\S+)$/)?.[1];
  if (!script) continue;
  if (!npmScripts[script]?.trim() || /^\s*echo\b/i.test(npmScripts[script])) {
    errors.push(`package.json: 必須の npm script ${script} が無いか echo に置き換わっている`);
  }
}
function requireSteps(wf, id, commands) {
  const job = workflows.get(wf)?.[id];
  const mandatory = (item) => item && item.if === undefined && !item['continue-on-error'];
  const steps = mandatory(job) && Array.isArray(job.steps) ? job.steps : [];
  let last = -1;
  for (const command of commands) {
    const dir = command.startsWith('cargo ') ? 'src-tauri' : '.';
    const index = steps.findIndex((step, i) => i > last && mandatory(step) &&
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

if (errors.length) {
  console.error('drift check failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log(`drift check ok (version ${Object.values(versions)[0]}, node ${nvmrc}, ${seen.size / 2} ADRs, ${guardIds.size} guards, ${acIds.size} acceptance criteria)`);
