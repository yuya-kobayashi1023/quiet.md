import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// 実際の workflow と版情報を使い、変更は一時ディレクトリに閉じる。workflow 自体は実行しない。
let root;
const read = (file) => readFileSync(join(root, file), 'utf8');
const write = (file, text) => writeFileSync(join(root, file), text);
const check = () => spawnSync(process.execPath, ['scripts/check-drift.mjs', root], { encoding: 'utf8' });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'quiet-drift-'));
  for (const dir of ['.specs/decisions', '.specs/quality', '.github/workflows', 'scripts', 'src', 'src-tauri/src', 'e2e', 'e2e-native']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const file of ['.nvmrc', 'README.md', 'package.json', 'package-lock.json', 'src-tauri/tauri.conf.json',
    'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', '.github/workflows/ci.yml', '.github/workflows/e2e.yml',
    '.github/workflows/release.yml']) {
    copyFileSync(file, join(root, file));
  }
  write('.specs/quality/guards.md', '## ガードではないもの\n' +
    ['ci.yml#frontend', 'ci.yml#rust', 'e2e.yml#web', 'e2e.yml#native', 'release.yml#release']
      .map((job) => `- \`.github/workflows/${job}\` — fixture`).join('\n'));
  write('.specs/quality/acceptance-criteria.md', '## A. 例\n- [x] AC-A-1 例 — 根拠: `e2e/sample.spec.ts::AC-A-1: 保存`');
  write('e2e/sample.spec.ts', 'test("AC-A-1: 保存", async () => { await save(); });');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('通常のテストと必須の検査を通す', () => {
  write('src/sample.test.ts', '// it.skip("例", () => {})\nit.each([1])("例", (n) => expect(n).toBe(1));');
  const result = check();
  expect(result.status, result.stderr).toBe(0);
});

it('テスト名を残した skip・only・空本体を検出する', () => {
  write('e2e/sample.spec.ts', 'test.skip("AC-A-1: 保存", async () => { await save(); });');
  write('e2e-native/native.spec.ts', 'test.describe.only("例", () => { test("例", async () => { /* 空 */ }); });');
  write('src/sample.test.ts', 'it.skip("例", () => run()); it.only("例", () => run()); it.each([1])("例", () => {}); it("未定義");');
  write('src-tauri/src/sample.rs', '#[test]\n#[ignore]\nfn skipped() { run(); }\n#[test]\nfn empty() { /* 空 */ }');
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/sample\.spec\.ts.*skip/);
  expect(result.stderr).toMatch(/native\.spec\.ts.*only/);
  expect(result.stderr).toMatch(/native\.spec\.ts.*空本体/);
  for (const reason of ['skip', 'only', '空本体', '本体が無い']) expect(result.stderr).toMatch(new RegExp(`sample.test.ts.*${reason}`));
  expect(result.stderr).toMatch(/sample\.rs.*ignore/);
  expect(result.stderr).toMatch(/sample\.rs.*空本体/);
});

it('必須ステップの echo 置換をジョブごとに検出する', () => {
  for (const file of ['ci.yml', 'e2e.yml', 'release.yml']) {
    const path = `.github/workflows/${file}`;
    write(path, read(path).replaceAll(/run: (npm run [\w:-]+|cargo .+)/g, 'run: echo "$1"'));
  }
  const result = check();
  expect(result.status).toBe(1);
  const commands = {
    'ci.yml#frontend': ['npm run check', 'npm run lint', 'npm run check:drift', 'npm run build', 'npm run check:bundle'],
    'ci.yml#rust': ['cargo test --locked', 'cargo clippy --locked --all-targets -- -D warnings'],
    'e2e.yml#web': ['npm run e2e'],
    'e2e.yml#native': ['npm run e2e:native:build', 'npm run e2e:native'],
  };
  commands['release.yml#release'] = [...Object.values(commands).flat(), 'npm run tauri:build'];
  for (const [job, runs] of Object.entries(commands)) {
    for (const run of runs) expect(result.stderr).toMatch(new RegExp(`${job}.*${run}$`, 'm'));
  }
});

it('npm script の echo 置換も検出する', () => {
  const pkg = JSON.parse(read('package.json'));
  pkg.scripts.lint = 'echo ' + pkg.scripts.lint;
  write('package.json', JSON.stringify(pkg));
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/package\.json.*lint/);
});

it('同版指定でも版確定後の検査を省けない', () => {
  const file = '.github/workflows/release.yml';
  write(file, read(file)
    .replace('run: npm run check:drift', 'if: false\n        run: npm run check:drift')
    .replace('      - run: npm run lint\n', '')
    .replace('      - name: バージョンを上げる', '      - run: npm run lint\n      - name: バージョンを上げる'));
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/release\.yml#release.*npm run check:drift/);
  expect(result.stderr).toMatch(/release\.yml#release.*npm run lint/);
});

it('package-lock.json の packages[""] だけの版ずれを検出する', () => {
  const lock = JSON.parse(read('package-lock.json'));
  lock.packages[''].version += '.1';
  write('package-lock.json', JSON.stringify(lock));
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('package-lock.json packages[""]');
});
