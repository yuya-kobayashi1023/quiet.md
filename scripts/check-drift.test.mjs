import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  for (const dir of ['.specs/decisions', '.specs/org', '.specs/ideas', '.specs/quality', '.github/workflows', 'scripts', 'src', 'src-tauri/src', 'e2e', 'e2e-native']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const file of ['.nvmrc', 'README.md', 'package.json', 'package-lock.json', 'src-tauri/tauri.conf.json',
    'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', '.github/workflows/ci.yml', '.github/workflows/e2e.yml',
    '.github/workflows/release.yml', 'vitest.config.ts', 'playwright.config.ts', 'playwright.native.config.ts',
    'scripts/check-drift.test.mjs', 'scripts/native-session.test.mjs', 'scripts/release-artifact.test.mjs', 'scripts/verify-nsis-upgrade.test.mjs', '.specs/org/issues.md', '.github/pull_request_template.md',
    '.specs/ideas/ideas.md', '.specs/org/growth.md', 'src-tauri/tauri.e2e.conf.json',
    'e2e-native/fixtures.ts', 'e2e-native/global-setup.ts', 'e2e-native/runtime.ts']) {
    copyFileSync(file, join(root, file));
  }
  for (const dir of ['docs/knowledge', 'docs/playbooks']) cpSync(dir, join(root, dir), { recursive: true });
  write('.specs/quality/guards.md', '## ガードではないもの\n' +
    [...['ci.yml#frontend', 'ci.yml#rust', 'e2e.yml#web', 'e2e.yml#native', 'release.yml#release']
      .map((job) => `.github/workflows/${job}`), 'scripts/check-drift.test.mjs', 'scripts/native-session.test.mjs', 'scripts/release-artifact.test.mjs', 'scripts/verify-nsis-upgrade.test.mjs']
      .map((t) => `- \`${t}\` — fixture`).join('\n'));
  write('.specs/quality/acceptance-criteria.md', '## A. 例\n- [x] AC-A-1 例 — 根拠: `e2e/sample.spec.ts::AC-A-1: 保存`');
  write('e2e/sample.spec.ts', 'test("AC-A-1: 保存", async () => { await save(); });');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// 失敗し、各パターンが stderr のどこかの行に合うことを確かめる。
const expectErrors = (...patterns) => {
  const result = check();
  expect(result.status, result.stdout).toBe(1);
  for (const pattern of patterns) expect(result.stderr).toMatch(pattern);
  return result.stderr;
};
const editJson = (file, edit) => { const data = JSON.parse(read(file)); edit(data); write(file, JSON.stringify(data)); };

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

it('options・文脈・別名によるスキップと失敗前提を検出する', () => {
  write('src/options.test.ts', [
    'it("a", { skip: true }, () => run());',
    'it("b", { only: true }, () => run());',
    'test("c", { todo: true }, () => run());',
    'it("d", () => run(), { fails: true });',
    'it("e", opts, () => run());',
    'it("f", { ...opts }, () => run());',
  ].join('\n'));
  write('src/context.test.ts', [
    'import { it as check, test as base } from "vitest";',
    'const t = base.extend({});',
    'it("g", ({ skip }) => { skip(); run(); });',
    'it("h", (ctx) => { ctx.skip(); run(); });',
    'it.fails("i", () => run());',
    'it.skipIf(cond)("j", () => run());',
    'describe.runIf(cond)("k", () => { it("l", () => run()); });',
    'it["skip"]("m", () => run());',
    'check.todo("n");',
    't.only("o", () => run());',
  ].join('\n'));
  write('e2e/runtime.spec.ts', [
    'test("p", async ({}, testInfo) => { testInfo.fixme(); await run(); });',
    'test("q", async () => { test.fail(); await run(); });',
  ].join('\n'));
  expectErrors(...['1', '2', '3', '4', '5', '6'].map((n) => new RegExp(`options\\.test\\.ts:${n} .*options`)),
    /context\.test\.ts:3 .*skip.*disabled/, /context\.test\.ts:4 \.skip/, /context\.test\.ts:5 \.fails/,
    /context\.test\.ts:6 \.skipIf/, /context\.test\.ts:7 \.runIf/, /context\.test\.ts:8 \.skip/,
    /context\.test\.ts:9 \.todo/, /context\.test\.ts:10 \.only/, /runtime\.spec\.ts:1 \.fixme/, /runtime\.spec\.ts:2 \.fail/);
});

it('条件つきの登録・途中の return・空の表を検出し、正当な形は通す', () => {
  write('src/conditional.test.ts', [
    'if (process.env.CI) { it("a", () => run()); }',
    'cond && describe("b", () => { it("c", () => run()); });',
    'it("d", () => { if (cond) return; run(); });',
    'it.each([])("e", () => run());',
  ].join('\n'));
  write('src/fine.test.ts', [
    'it("f", { timeout: 1000 }, () => run());',
    'it("g", () => run(), 5000);',
    'it("h", async () => { await run(); return done(); });',
    'it("i", () => { const pick = (x) => { if (x) return 1; return 2; }; expect(pick(1)).toBe(1); });',
    'for (const n of [1, 2]) it(`j${n}`, () => run(n));',
  ].join('\n'));
  write('e2e/fine.spec.ts', 'test("AC-A-1: 例", { tag: "@x" }, async () => { await test.step("s", async () => { if (a) return; }); });');
  const stderr = expectErrors(/conditional\.test\.ts:1 .*conditional/, /conditional\.test\.ts:2 .*conditional/,
    /conditional\.test\.ts:3 .*early-return/, /conditional\.test\.ts:4 .*empty-each/);
  expect(stderr).not.toMatch(/fine\.(test|spec)\.ts/);
});

it('npm run check から単体テストを外す・絞る変更を検出する', () => {
  editJson('package.json', (pkg) => {
    pkg.scripts.check = 'npm run typecheck';
    pkg.scripts.test = 'vitest run -t 保存';
    pkg.scripts.pretypecheck = 'exit 0';
  });
  expectErrors(/package\.json: 必須の npm script check が/, /package\.json: 必須の npm script test が/,
    /package\.json: pretypecheck が/);
});

it('テスト設定で対象を絞る・除外する変更を検出する', () => {
  write('vitest.config.ts', read('vitest.config.ts')
    .replace('include: [', 'passWithNoTests: true, exclude: ["src/domain/**"], include: [')
    .replace(', "scripts/check-drift.test.mjs"', ''));
  write('playwright.config.ts', read('playwright.config.ts').replace('testDir: "e2e",', 'testDir: "e2e", grepInvert: /AC-/,'));
  write('playwright.native.config.ts', read('playwright.native.config.ts')
    .replace('testDir: "e2e-native",', 'testDir: "e2e-native", testIgnore: "**/file-io.spec.ts",'));
  expectErrors(/vitest\.config\.ts: 設定の passWithNoTests/, /vitest\.config\.ts: 設定の exclude/,
    /vitest\.config\.ts: test\.include が/, /playwright\.config\.ts: 設定の grepInvert/,
    /playwright\.native\.config\.ts: 設定の testIgnore/);
});

it('Rust のテストを cfg・cfg_attr・Cargo.toml で外す変更を検出し、例外は意図つきで許す', () => {
  write('src-tauri/src/sample.rs', [
    '#[cfg(test)]',
    'mod tests {',
    '    const S: &str = "#[ignore] { }";',
    '    #[cfg(any())]',
    '    #[test]',
    '    fn never() { run(); }',
    '    #[cfg_attr(windows, ignore)]',
    '    #[test]',
    '    fn ignored_on_ci() { run(); }',
    '    #[test]',
    '    fn trivially_ok() -> Result<(), ()> { Ok(()) }',
    '    #[cfg(windows)]',
    '    #[test]',
    '    fn windows_only() { run(); }',
    '}',
    '#[cfg(all(test, target_os = "linux"))]',
    'mod linux_tests {',
    '    #[test]',
    '    fn on_linux() { run(); }',
    '}',
    '#[cfg(not(windows))]',
    'mod elsewhere {',
    '    #[cfg(test)]',
    '    mod tests {',
    '        #[test]',
    '        fn not_on_ci() { run(); }',
    '    }',
    '}',
  ].join('\n'));
  write('src-tauri/Cargo.toml', read('src-tauri/Cargo.toml').replace('[lib]\n', '[lib]\ntest = false\n'));
  write('scripts/test-exceptions.json', JSON.stringify([
    { file: 'src-tauri/src/sample.rs', rule: 'rust-cfg', target: 'windows_only', why: 'CI（windows-latest）で走る' },
    { file: 'src-tauri/src/sample.rs', rule: 'rust-cfg', target: 'gone', why: '消えたテスト' },
    { file: 'src-tauri/src/sample.rs', rule: 'rust-cfg', target: 'on_linux', why: '' },
  ]));
  const stderr = expectErrors(/sample\.rs:\d+ fn never: cfg\(any\(\)\)/, /sample\.rs:\d+ #\[cfg_attr\(windows, ignore/,
    /sample\.rs:\d+ fn trivially_ok は空本体/, /sample\.rs:\d+ fn not_on_ci: cfg\(not\(windows\)\)/,
    /Cargo\.toml: test = false/, /test-exceptions\.json: .* gone はもう使われていない/,
    /test-exceptions\.json: .* on_linux に why/);
  expect(stderr).not.toMatch(/windows_only/);
  expect(stderr).not.toMatch(/sample\.rs:3 /);
});

it('必須ステップの shell 差し替えを検出する', () => {
  const file = '.github/workflows/ci.yml';
  write(file, read(file).replace('      - run: npm run check\n', '      - run: npm run check\n        shell: "echo {0}"\n'));
  expectErrors(/ci\.yml#frontend: 必須ステップが無いか実行順が違う: npm run check$/m);
});

it('アイデア台帳・育成台帳・技術ナレッジの欠けと PR テンプレートの学び欄の欠けを検出する', () => {
  write('.specs/ideas/ideas.md', read('.specs/ideas/ideas.md')
    .replace(/^- 判断理由: .*\n/m, '').replace('- 重さ: 小', '- 重さ: 特大').replace('- 状態: 候補', '- 状態: やる'));
  write('.specs/org/growth.md', read('.specs/org/growth.md')
    .replace(/^- 初回受け入れ率: 未測定$/m, '- 初回受け入れ率: たぶん高い')
    .replace(/^- 苦手: .*\n/m, '').replace('docs/playbooks/small-test-pr.md', 'docs/playbooks/missing.md'));
  const note = 'docs/knowledge/tauri-window-state-emit-to.md';
  write(note, read(note).replace(/^- 最終確認日: .*$/m, ''));
  write('docs/knowledge/unindexed.md', '# 例\n\n- 最終確認日: 2026-12-16\n');
  write('.github/pull_request_template.md', read('.github/pull_request_template.md').replace('## 学び（ナレッジに足すもの）', '## メモ'));
  expectErrors(/ideas\.md IDEA-\d+: 「判断理由」が無い/, /ideas\.md IDEA-\d+: 重さは/, /ideas\.md IDEA-\d+: 状態は/,
    /growth\.md .+: 初回受け入れ率は/, /growth\.md .+: 「苦手」が無い/, /growth\.md .+: 手順書 `docs\/playbooks\/missing\.md`/,
    /tauri-window-state-emit-to\.md: 「- 最終確認日/, /unindexed\.md が索引/, /pull_request_template\.md: 「## 学び/);
});

it('実アプリの E2E で画面のフォーカスを奪う API と、CDP の接続前の待ち漏れを検出し、例外は意図つきで許す', () => {
  write('e2e-native/focus.spec.ts', [
    '// コメントの bringToFront は見ない',
    'test("例", async ({ page }) => {',
    '  await page.bringToFront();',
    '  await page.evaluate(() => navigator.clipboard.writeText("x"));',
    '  spawnSync("powershell", ["-c", "$w.SendKeys(\'x\')"]);',
    '  await page["bringToFront"]();',
    '});',
  ].join('\n'));
  write('src/window.ts', 'export const raise = () => getCurrentWindow().setFocus();');
  write('src-tauri/src/sample.rs', [
    '// window.set_focus() はコメントなので見ない',
    'fn raise(w: &WebviewWindow) { let _ = w.set_focus(); let _ = w.unminimize(); }',
    'fn open(app: &AppHandle) { let _ = WebviewWindowBuilder::new(app, "x", url).build(); }',
  ].join('\n'));
  editJson('src-tauri/tauri.e2e.conf.json', (c) => {
    c.app.windows[0].focus = true;
    c.app.windows[0].additionalBrowserArgs += ' --disable-features=Other';
  });
  write('e2e-native/runtime.ts', read('e2e-native/runtime.ts').replaceAll(/t\.type === "page"/g, 'true'));
  const stderr = expectErrors(/focus\.spec\.ts:3 bringToFront: .*focus-steal/, /focus\.spec\.ts:4 clipboard:/,
    /focus\.spec\.ts:5 SendKeys:/, /focus\.spec\.ts:6 bringToFront:/, /src\/window\.ts:1 setFocus:/,
    /sample\.rs:2 set_focus: .*bring_to_front/, /sample\.rs:2 unminimize:/, /sample\.rs:3 WebviewWindowBuilder: focused/,
    /tauri\.e2e\.conf\.json: 窓 main が focus: false でない/, /tauri\.e2e\.conf\.json: .*CalculateNativeWinOcclusion/,
    /runtime\.ts:\d+ connectOverCDP の前に/);
  expect(stderr).not.toMatch(/focus\.spec\.ts:1 /);
  expect(stderr).not.toMatch(/sample\.rs:1 /);

  // 理由つきの例外は通す。理由の無い例外は誤り。
  write('scripts/test-exceptions.json', JSON.stringify([
    { file: 'e2e-native/focus.spec.ts', rule: 'focus-steal', target: 'bringToFront', why: '例外の例' },
    { file: 'src-tauri/src/sample.rs', rule: 'focus-steal', target: 'unminimize', why: '' },
  ]));
  const excepted = expectErrors(/focus\.spec\.ts:4 clipboard:/, /test-exceptions\.json: .* unminimize に why/);
  expect(excepted).not.toMatch(/focus\.spec\.ts:\d+ bringToFront/);
});

it('実アプリの E2E の globalSetup・connectOverCDP 全ファイル検査・起動失敗時 EBWebView クリーンアップの欠落を検出し、正当な形は通す', () => {
  // 正当な構成はそのまま通る。
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  // 1) globalSetup の設定欠落、別ファイルでの無防備な connectOverCDP、launch() / globalSetup の EBWebView クリーンアップ欠落を検出する。
  const origConfig = read('playwright.native.config.ts');
  const origFixtures = read('e2e-native/fixtures.ts');
  const origGlobalSetup = read('e2e-native/global-setup.ts');
  const origRuntime = read('e2e-native/runtime.ts');

  write('playwright.native.config.ts', origConfig.replace(/\s*globalSetup:[^\n]*\n/, '\n'));
  write('e2e-native/rogue-cdp.ts', 'export async function bad(chromium: any) { return chromium.connectOverCDP("http://127.0.0.1:9223"); }');
  write('e2e-native/fixtures.ts', origFixtures.replace('cleanupAfterStartupFailure(running, { port: CDP_PORT, log });', 'forceKill(running, { port: CDP_PORT });'));
  expectErrors(
    /playwright\.native\.config\.ts: globalSetup が静的文字列で設定されていない/,
    /rogue-cdp\.ts: \/json\/list で CDP の target を見ていない/,
    /rogue-cdp\.ts:1 connectOverCDP の前に、type が page のアプリのページを待っていない/,
    /e2e-native\/fixtures\.ts: launch\(\) の起動失敗 catch 経路に EBWebView（LOCALAPPDATA）のクリーンアップが無い/,
  );

  // 2) globalSetup が存在しないファイルを指している場合を検出する。
  write('playwright.native.config.ts', origConfig.replace('./e2e-native/global-setup.ts', './e2e-native/missing-setup.ts'));
  write('e2e-native/fixtures.ts', origFixtures);
  rmSync(join(root, 'e2e-native/rogue-cdp.ts'));
  expectErrors(/playwright\.native\.config\.ts: globalSetup のファイル e2e-native\/missing-setup\.ts が存在しない/);

  // 3) runtime.ts から EBWebView 削除を外した場合（コメントに書いても AST で検出）と global-setup.ts のフォーカス奪取を検出する。
  write('playwright.native.config.ts', origConfig);
  write('e2e-native/runtime.ts', origRuntime.replace('await removeDirWithRetry(ebDir);', '// EBWebView LOCALAPPDATA rm(ebDir)'));
  write('e2e-native/global-setup.ts', origGlobalSetup + '\nexport const steal = (p: any) => p.bringToFront();\n');
  expectErrors(
    /e2e-native\/fixtures\.ts: launch\(\) の起動失敗 catch 経路に EBWebView（LOCALAPPDATA）のクリーンアップが無い/,
    /e2e-native\/global-setup\.ts: ウォームアップ失敗時の catch 経路に EBWebView（LOCALAPPDATA）のクリーンアップが無い/,
    /e2e-native\/global-setup\.ts:\d+ bringToFront: .*focus-steal/,
  );
});

it('実アプリの E2E で入力の直後に点が無いことだけで保存を待つ形を検出し、点が出たのを見てから待つ形は通す', () => {
  // 入力 → 点が出た → ディスク → 点が無い の順と、ディスク poll の無い手動保存は通る。for の本体も自分の順で見る。
  write('e2e-native/save.spec.ts', [
    'test("例", async ({ app }) => {',
    '  await app.page.keyboard.type("x");',
    '  await expect(app.dirtyDot).toBeVisible();',
    '  await expect.poll(() => read(file)).toBe("x");',
    '  await expect(app.dirtyDot).toHaveCount(0);',
    '  await expect.poll(() => read(other)).toBe("y");',
    '  await app.page.keyboard.type("m");',
    '  await expect(app.dirtyDot).toBeVisible();',
    '  await app.page.keyboard.press("Control+s");',
    '  await expect(app.dirtyDot).toHaveCount(0);',
    '  expect(await read(file)).toBe("m");',
    '  await app.openNote("other.md");',
    '  await expect.poll(() => read(other)).toBe("y");',
    '  for (const win of [app]) {',
    '    await win.replaceBody("y");',
    '    await expect(win.dirtyDot).toBeVisible();',
    '    await expect(win.dirtyDot).toHaveCount(0);',
    '  }',
    '});',
  ].join('\n'));
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  // 入力の直後に点が無いことだけを待つ（keyboard.type・insertText・replaceBody）、
  // および点が出たあとディスクの中身（expect.poll）より先に点が無いことを待つ逆順を止める。
  write('e2e-native/save.spec.ts', [
    'test("例", async ({ app }) => {',
    '  await app.page.keyboard.type("x");',
    '  await expect(app.dirtyDot).toHaveCount(0);',
    '  for (const win of [app]) {',
    '    await win.replaceBody("y");',
    '    await expect(win.editor).toHaveText("y");',
    '    await expect(win.dirtyDot).toHaveCount(0);',
    '  }',
    '  await app.page.keyboard.insertText("z");',
    '  await expect.poll(() => read(file)).toBe("z");',
    '  await expect(app.dirtyDot).toHaveCount(0);',
    '  await app.page.keyboard.type("w");',
    '  await expect(app.dirtyDot).toBeVisible();',
    '  await expect(app.dirtyDot).toHaveCount(0);',
    '  await expect.poll(() => read(file)).toContain("w");',
    '  for (const win of [app]) {',
    '    await win.replaceBody("v");',
    '    await expect(win.dirtyDot).toBeVisible();',
    '    await expect(win.dirtyDot).toHaveCount(0);',
    '    await expect.poll(() => readFile(file, "utf8")).toBe("v");',
    '  }',
    '});',
  ].join('\n'));
  expectErrors(
    /save\.spec\.ts:3 .*vacuous-save-wait、G-029/,
    /save\.spec\.ts:7 .*vacuous-save-wait、G-029/,
    /save\.spec\.ts:11 .*vacuous-save-wait、G-029/,
    /save\.spec\.ts:14 .*vacuous-save-wait、G-029/,
    /save\.spec\.ts:19 .*vacuous-save-wait、G-029/,
  );
});

it('通知の統一ルール（ADR-036 §3）の違反と info_only / legacy_info_only の禁止を検出し、正当な形は通す', () => {
  mkdirSync(join(root, 'src/app'), { recursive: true });
  mkdirSync(join(root, 'src/ui/components'), { recursive: true });
  mkdirSync(join(root, 'src/features/custom'), { recursive: true });

  // 正当なファイル: コメント内の alert / role="alert"、許可済み direct_response_exception、catch/guard 内の action_required、許可済み通知基盤 UI、空の notification-exceptions.json
  write('src/app/App.tsx', [
    '// alert("コメント内の文字は検出しない") role="alert" showToast("コメント")',
    'const onSave = async () => {',
    '  if (!ready) { showToast({ urgency: "action_required", message: "先に開いてください" }); return; }',
    '  try { await run(); } catch { showToast({ urgency: "action_required", message: "失敗しました" }); }',
    '};',
    'const archive = () => { showToast({ urgency: "action_required", message: "アーカイブしました", actions: [{ label: "元に戻す", onClick: () => undo() }] }); };',
  ].join('\n'));
  // direct_response_exception の固定 2 箇所（遅延読み込みのモジュールに置いている。#95）。
  mkdirSync(join(root, 'src/features/preview'), { recursive: true });
  write('src/features/preview/PrintSheet.tsx',
    'export function notifyPdfDone() { showToast({ urgency: "direct_response_exception", message: "PDF を保存しました" }); }');
  write('src/app/AppCommandPalette.tsx',
    'async function showReadingTime() { showToast({ urgency: "direct_response_exception", message: "約 1 分" }); }');
  write('src/ui/components/Banner.tsx', 'export const Banner = () => <div role="alert" aria-live="polite" />;');
  write('.specs/quality/guards.md', read('.specs/quality/guards.md') + '\n- `scripts/notification-exceptions.json` — fixture');
  write('scripts/notification-exceptions.json', '[]\n');
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  // 違反ケースを一括で仕込み、すべて検出されることを確かめる。
  write('src/features/custom/Bad.tsx', [
    'export function Bad(showToast: (x: unknown) => void, dyn: string, req: object) {',
    '  window.alert("ng");',
    '  confirm("ng");',
    '  globalThis.prompt("ng");',
    '  showToast("文字列 1 引数");',
    '  showToast({ urgency: dyn, message: "動的 urgency" });',
    '  showToast({ ...req });',
    '  showToast({ urgency: "direct_response_exception", message: "未許可の直接応答" });',
    '  showToast({ urgency: "legacy_info_only", message: "移行済み例外の再使用" });',
    '  showToast({ urgency: "info_only", message: "知らせるだけの Toast" });',
    '  showToast({ urgency: "action_required", message: "通常完了に action_required" });',
    '  return <dialog><div role="status" aria-live="polite"><span role="alert">x</span></div></dialog>;',
    '}',
  ].join('\n'));
  write('scripts/notification-exceptions.json', JSON.stringify([
    { file: 'src/app/App.tsx', message: 'パスをコピーしました', why: '再追加の試み' },
  ]));
  // 許可ファイル（AppCommandPalette.tsx）内でも未許可関数での direct_response_exception を検出する。
  write('src/app/AppCommandPalette.tsx', read('src/app/AppCommandPalette.tsx') + '\nconst sneaky = () => showToast({ urgency: "direct_response_exception", message: "追加" });\n');

  const stderr = expectErrors(
    /Bad\.tsx:2 window\.alert\(\)/,
    /Bad\.tsx:3 confirm\(\)/,
    /Bad\.tsx:4 globalThis\.prompt\(\)/,
    /Bad\.tsx:5 showToast: 静的オブジェクトリテラル/,
    /Bad\.tsx:6 showToast: urgency は許可された静的文字列リテラル/,
    /Bad\.tsx:7 showToast: スプレッドで urgency/,
    /Bad\.tsx:8 showToast: direct_response_exception は許可された固定 2 箇所のみ/,
    /Bad\.tsx:9 showToast: 知らせるだけ（legacy_info_only）の Toast は禁止/,
    /Bad\.tsx:10 showToast: 知らせるだけ（info_only）の Toast は禁止/,
    /Bad\.tsx:11 showToast: 押せる actions の無い action_required を通常完了経路に置けない/,
    /Bad\.tsx:12 <dialog>: 許可一覧外のファイルで/,
    /Bad\.tsx:12 role="status": 許可一覧外のファイルで/,
    /Bad\.tsx:12 aria-live: 許可一覧外のファイルで/,
    /Bad\.tsx:12 role="alert": 許可一覧外のファイルで/,
    /AppCommandPalette\.tsx:\d+ showToast: direct_response_exception は許可された固定 2 箇所のみ.*sneaky/,
    /notification-exceptions\.json: 移行完了済みのため空配列 \[\] でなければならない/,
  );
  expect(stderr).not.toMatch(/Banner\.tsx/);
  expect(stderr).not.toMatch(/App\.tsx:1 /);
});

it('通知の統一ルール（G-003）の action_required ガード・別名呼び出し・スプレッド属性の抜け道を塞ぎ、正当な失敗経路は通す', () => {
  mkdirSync(join(root, 'src/features/custom'), { recursive: true });

  // 正当な失敗経路・前提ガード・別名でない受け渡し（どれもエラーにしない）
  write('src/features/custom/Good.tsx', [
    'export function good(showToast: ShowToast, target: unknown, ready: boolean) {',
    '  if (target) open(); else { showToast({ urgency: "action_required", message: "見つかりません" }); }',
    '  if (!ready) { showToast({ urgency: "action_required", message: "先に開いてください" }); return; }',
    '  open({ showToast });',
    '}',
    'export const onDone = (path: string, error: unknown) => { if (!error) return; showToast({ urgency: "action_required", message: "失敗" }); };',
    'export const forget = (error: unknown) => { if (!(error instanceof NativeError && error.code === "NOT_FOUND")) return false; showToast({ urgency: "action_required", message: "無い" }); return true; };',
    'export const onPdf = (error: unknown) => { if (error) { showToast({ urgency: "action_required", message: "失敗" }); return; } };',
    'export const later = () => run().catch(() => showToast({ urgency: "action_required", message: "失敗" }));',
    'export const fromCtx = ({ showToast }: Ctx) => showToast({ urgency: "action_required", message: "x", actions: [{ label: "開く", onClick: open }] });',
    'export const hookDep = (showToast: ShowToast) => useCallback(() => { showToast({ urgency: "action_required", message: "x", actions: [{ label: "開く", onClick: () => open() }] }); }, [showToast]);',
    'export const Img = () => <i {...{ role: "img" }} />;',
  ].join('\n'));
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  write('src/features/custom/Loop.tsx', [
    'export function loop(showToast: ShowToast, failed: boolean, ok: boolean, count: number) {',
    '  if (failed) { retry(); } else { showToast({ urgency: "action_required", message: "else の通常完了" }); }',
    '  if (count > 0) { save(); } else { showToast({ urgency: "action_required", message: "比較の else" }); }',
    '  if (!(count > 0)) { showToast({ urgency: "action_required", message: "否定した任意の式" }); return; }',
    '  if (!(ok === false)) { showToast({ urgency: "action_required", message: "二重否定の成功" }); return; }',
    '}',
    'export const afterErrorReturn = (error: unknown) => { if (error) return; showToast({ urgency: "action_required", message: "成功経路" }); };',
    'export const thenCatch = () => run().then(() => showToast({ urgency: "action_required", message: "then の成功" })).catch(() => {});',
    'export const alias = () => { const notify = showToast; notify({ message: "別名" }); };',
    'export const alias2 = ({ showToast: t }: Ctx) => t({ message: "分割代入" });',
    'export const alias3 = () => showToast.call(null, { message: "call" });',
    'export const direct = () => setToast({ id: 1, message: "直呼び", actions: [] });',
    'export const passSetter = () => register(setToast);',
    'export const typed = (notify: ShowToast) => notify({ message: "型付きの別名" });',
    'export const box = { notify: showToast };',
    'export const nonNull = (v: unknown) => showToast!(v);',
    'export const parens = (v: unknown) => ((showToast))(v);',
    'export const nonNullCall = (v: unknown) => showToast!.call(null, v);',
    'export const arrAlias = () => { const [send] = [showToast]; send({ message: "配列別名" }); };',
    'export const defaultAlias = () => { const [send = showToast] = []; send({ message: "デフォルト別名" }); };',
    'export const Spread = () => <div {...{ role: "alert" }} />;',
    'export const Spread2 = () => <div {...{ "aria-live": "polite" }} />;',
    'const attrs = { role: "status" }; export const Spread3 = () => <div {...attrs} />;',
  ].join('\n'));

  const stderr = expectErrors(
    /Loop\.tsx:2 showToast: 押せる actions の無い action_required を通常完了経路に置けない/,
    /Loop\.tsx:3 showToast: 押せる actions の無い action_required/,
    /Loop\.tsx:4 showToast: 押せる actions の無い action_required/,
    /Loop\.tsx:5 showToast: 押せる actions の無い action_required/,
    /Loop\.tsx:7 showToast: 押せる actions の無い action_required/,
    /Loop\.tsx:8 showToast: 押せる actions の無い action_required/,
    /Loop\.tsx:9 notify: showToast の別名を作れない/,
    /Loop\.tsx:10 showToast: 分割代入で別名にできない/,
    /Loop\.tsx:11 showToast\.call: 別名で呼ばず/,
    /Loop\.tsx:12 setToast: トーストは showToast/,
    /Loop\.tsx:13 setToast: 別名や引数で持ち出せない/,
    /Loop\.tsx:14 notify: ShowToast 型の変数・引数は showToast と名付ける/,
    /Loop\.tsx:15 showToast: 別のキー名のプロパティに入れて別名にできない/,
    /Loop\.tsx:16 showToast: 静的オブジェクトリテラル/,
    /Loop\.tsx:17 showToast: 静的オブジェクトリテラル/,
    /Loop\.tsx:18 showToast\.call: 別名で呼ばず/,
    /Loop\.tsx:19 showToast: 配列へ入れて別名や間接呼び出しにできない/,
    /Loop\.tsx:20 showToast: デフォルト値で別名にできない/,
    /Loop\.tsx:21 role="alert": 許可一覧外のファイルで通知ロールを新設できない/,
    /Loop\.tsx:22 aria-live: 許可一覧外のファイルでライブリージョンを新設できない/,
    /Loop\.tsx:23 role="status": 許可一覧外のファイルで通知ロールを新設できない/,
  );
  expect(stderr).not.toMatch(/Good\.tsx/);
});

it('通知の統一ルール（G-003）の data_risk_supplement の流用・空の actions・計算した名前・間接呼び出しを検出する（#107）', () => {
  mkdirSync(join(root, 'src/app'), { recursive: true });
  mkdirSync(join(root, 'src/features/shell'), { recursive: true });

  // data_risk_supplement の固定 2 箇所と、許可した受け渡しは通す。
  const app = [
    'const handleProblem = useCallback(async (action) => { try { await action(); } catch (e) { showToast({ urgency: "data_risk_supplement", message: "x" }); } }, [showToast]);',
    'const pdf = (m) => m.notifyPdfDone(showToast, path, error);',
    'const { closeDocument } = useDocumentClose(cursorRef, showToast);',
  ].join('\n');
  write('src/app/App.tsx', app);
  write('src/features/shell/use-document-close.tsx',
    'const closeDocument = useCallback(async () => { if (!(await close())) { showToast({ urgency: "data_risk_supplement", message: "x" }); } }, [showToast]);');
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  // 許可したファイルでも、別の関数と 2 回目の使用は通さない。
  write('src/app/App.tsx', app + '\n' + [
    'const onSaved = () => showToast({ urgency: "data_risk_supplement", message: "保存しました" });',
    'const other = () => { const handleProblem = () => showToast({ urgency: "data_risk_supplement", message: "2 回目" }); };',
  ].join('\n'));
  const req = (actions) => `showToast({ urgency: "action_required", message: "完了", actions: ${actions} });`;
  write('src/app/Loop.ts', [
    'export const a = () => showToast({ urgency: "data_risk_supplement", message: "完了" });',
    ...['[{}]', '[undefined]', '[...[]]', '[{ label: "", onClick: () => run() }]', '[{ label: "閉じる", onClick: () => {} }]',
      '[{ label: "閉じる", onClick: () => undefined }]', '[{ label: "閉じる" }]', '[{ label: "開く", onClick: () => run() }, {}]']
      .map((actions) => `export const b = () => ${req(actions)}`),
    'export const c1 = () => deps["show" + "Toast"](request);',
    'export const c2 = () => deps[`show${"Toast"}`](request);',
    'const KEY = "showToast"; export const c3 = () => deps[KEY](request);',
    'export const c4 = () => { const { ["show" + "Toast"]: send } = deps; send(request); };',
    'export const c5 = () => deps[["show", "Toast"].join("")]({ urgency: "action_required", message: "完了" });',
    'export const d1 = () => Reflect.apply(deps.showToast, null, [request]);',
    'export const d2 = () => Function.prototype.call.call(showToast, null, request);',
    'export const d3 = () => Reflect.get(deps, "showToast")(request);',
    'export const d4 = () => { const { apply } = Reflect; apply(showToast, null, [request]); };',
  ].join('\n'));
  expectErrors(
    /App\.tsx:4 showToast: data_risk_supplement は許可された固定 2 箇所のみ（onSaved/,
    /App\.tsx:5 showToast: data_risk_supplement は許可された固定 2 箇所のみ（handleProblem/,
    /Loop\.ts:1 showToast: data_risk_supplement は許可された固定 2 箇所のみ/,
    ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => new RegExp(`Loop\\.ts:${n} showToast: 押せる actions の無い action_required`)),
    /Loop\.ts:10 showToast: 静的オブジェクトリテラル/,
    /Loop\.ts:11 showToast: 静的オブジェクトリテラル/,
    /Loop\.ts:12 showToast: 静的オブジェクトリテラル/,
    /Loop\.ts:13 showToast: 分割代入で別名にできない/,
    /Loop\.ts:14 showToast: urgency 付きの通知は/,
    /Loop\.ts:15 showToast: メソッドや Reflect へ渡して/,
    /Loop\.ts:16 showToast: メソッドや Reflect へ渡して/,
    /Loop\.ts:17 showToast: 名前を文字列で渡して/,
    /Loop\.ts:18 showToast: メソッドや Reflect へ渡して/,
  );
});

it('通知の統一ルール（G-003）の、実行時の名前での取り出し・値としての持ち出し・型や部品の別名を検出する（PR #119 の後続）', () => {
  mkdirSync(join(root, 'src/app'), { recursive: true });
  mkdirSync(join(root, 'src/features/custom'), { recursive: true });

  // 正当な形: 添字の値を読む・静的な名前で呼ぶ・同じ名前で受け渡す。
  const app = [
    'import { Toast, type ShowToast, type ToastState } from "@/ui/components/Banner";',
    'const [toast, setToast] = useState<ToastState | null>(null);',
    'const { closeDocument } = useDocumentClose(cursorRef, showToast);',
    'export function App() {',
    '  if (!ready) return null;',
    '  return (<div><Toast toast={toast} onDismiss={() => setToast(null)} /></div>);',
    '}',
  ].join('\n');
  write('src/app/App.tsx', app);
  write('src/features/custom/Fine.tsx', [
    'import type { ShowToast } from "@/ui/components/Banner";',
    'interface Deps { showToast: ShowToast }',
    'export const read = (rows: string[], i: number) => { const row = rows[i]; use(row); return rows[i + 1]; };',
    'const OPEN = "open"; export const call = (deps: Deps) => { deps[OPEN](); deps["open"](); };',
    'export const pass = ({ showToast }: Deps) => <Child showToast={showToast} open={() => run({ showToast })} />;',
    // 別のスコープの同名は別の変数。値を読むだけの fn と、呼び出す fn を混ぜない。
    'export function element(items: string[], i: number) { const fn = items[i]; return fn; }',
    'export const subscribe = () => { let fn: (() => void) | null = null; void listen().then((f) => { fn = f; }); return () => fn?.(); };',
    'export const shadow = (rows: Fn[], i: number) => { const fn = rows[i]; use(fn); return run((fn: Fn) => fn()); };',
    'export const k1 = (deps: Deps) => { const KEY = "open"; deps[KEY](); }; export const k2 = (deps: Deps) => { const KEY = "close"; deps[KEY](); };',
    'const retry = () => run(); export const act = ({ showToast }: Deps) => showToast({ urgency: "action_required", message: "x", actions: [{ label: "再試行", onClick: retry }] });',
  ].join('\n'));
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  const cases = [
    // 実行時に組み立てた名前で取り出し、引数も変数で渡す形。
    ['export const a = (deps, name, req) => deps[name](req);', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, name, req) => { const send = deps[name]; send(req); };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, name, req) => { let send; send = deps[name]; send(req); };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, name, req) => { const { [name]: send } = deps; send(req); };', '実行時に決まる名前で分割代入'],
    ['export const a = (deps, name, req) => deps[name].call(null, req);', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, ok, name, req) => (ok ? deps[name] : other)(req);', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, req) => deps[["show", "Toast"].join("")](req);', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, req) => Object.values(deps)[0](req);', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, name, req) => Reflect.get(deps, name)(req);', 'Reflect: '],
    // 別名・条件式・代入式をまたいで渡す形。
    ['export const a = (deps, key, req) => { const picked = deps[key]; const send = picked; send(req); };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, key, req) => { const picked = deps[key]; (picked ?? fallback)(req); };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, key, ok, req) => { const picked = deps[key]; const send = ok ? picked : other; send.call(null, req); };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, key, req) => { let x, y; x = y; y = x; y = deps[key]; x(req); };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, key, req) => { let send; (send = deps[key])(req); };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, key, req) => { const send = deps[key]; return () => { send(req); }; };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, key, req) => { if (key) { var send = deps[key]; } send(req); };', '実行時に決まる名前で取り出した関数'],
    ['export const a = (deps, key, req) => globalThis.Reflect.get(deps, key)(req);', 'Reflect: '],
    ['export const a = (deps, key, req) => window["Reflect"].get(deps, key)(req);', 'Reflect: '],
    ['export const a = (deps, key, req) => { const { Reflect: r } = globalThis; return r.get(deps, key)(req); };', 'Reflect: '],
    // 引数で隠した同名の const に畳んで、別の名前と取り違えない。
    ['const name = "open"; export const a = (deps, name, req) => deps[name](req);', '実行時に決まる名前で取り出した関数'],
    // 値としての持ち出し。
    ['export const a = (showToast, send, req) => { send(showToast, req); };', 'showToast: メソッドや Reflect へ渡して'],
    ['export const a = (showToast, req) => { const get = () => showToast; get()(req); };', 'showToast: 値として持ち出せない'],
    ['export function a({ showToast }) { return showToast; }', 'showToast: 値として持ち出せない'],
    ['export const a = (deps, ok, req) => (ok ? deps.showToast : other)(req);', 'showToast: 値として持ち出せない'],
    ['export const a = (showToast, req) => { const send = showToast ?? other; send(req); };', 'showToast: 値として持ち出せない'],
    ['export const a = ({ showToast }) => <Child notify={showToast} />;', 'showToast: 値として持ち出せない'],
    ['export const a = (showToast) => new Sender(showToast);', 'showToast: 値として持ち出せない'],
    ['export class A { notify = deps.showToast; }', 'showToast: 値として持ち出せない'],
    // 型と部品の別名。
    ['interface Deps { notify: ShowToast }', 'ShowToast: 型は'],
    ['type Notify = ShowToast;', 'ShowToast: 型は'],
    ['export const a = (send: typeof showToast) => send(req);', 'showToast: 値として持ち出せない'],
    ['import type { ToastRequest } from "@/ui/components/Banner";', 'ToastRequest: 別名や許可外'],
    ['import { Toast as T } from "@/ui/components/Banner";', 'Toast: 別名や許可外'],
    ['import * as banner from "@/ui/components/Banner";', 'Banner\\.tsx をまとめて'],
    ['export const a = () => import("@/ui/components/Banner");', 'Banner\\.tsx をまとめて'],
    ['const [note, push] = useState<ToastState | null>(null);', 'ToastState: '],
    ['export const a = () => <Toast toast={{ id: 1, message: "保存しました", actions: [] }} />;', '<Toast>: '],
    // 何もしない操作を変数に置いても actions と数えない。
    ['const noop = () => {}; export const a = (showToast) => showToast({ urgency: "action_required", message: "完了", actions: [{ label: "閉じる", onClick: noop }] });', 'showToast: 押せる actions の無い'],
    ['const NONE = ""; export const a = (showToast) => showToast({ urgency: "action_required", message: "完了", actions: [{ label: NONE, onClick: () => run() }] });', 'showToast: 押せる actions の無い'],
  ];
  // 1 行 1 ファイルに分ける（同じ名前の束縛が互いの判定に影響しないように）。
  cases.forEach(([code], i) => write(`src/features/custom/Case${i}.tsx`, code));
  const stderr = expectErrors(...cases.map(([, message], i) => new RegExp(`Case${i}\\.tsx:1 ${message}`)));
  expect(stderr).not.toMatch(/Fine\.tsx|App\.tsx/);
  cases.forEach((_, i) => rmSync(join(root, `src/features/custom/Case${i}.tsx`)));

  // <Toast> は App の return に 1 つだけ。同じ JSX の複製・部品の別名・繰り返しで 2 件同時に出させない（U-026）。
  const element = '<Toast toast={toast} onDismiss={() => setToast(null)} />';
  const only = '<Toast>: 描画は App の return の JSX に直接 1 つだけ';
  const asValue = 'Toast: 部品を値として持ち出せない';
  const extra = [
    [`export const Other = () => ${element};`, only],
    ['const T = Toast; export const again = () => <T toast={{ id: 1, message: "done", actions: [] }} onDismiss={() => {}} />;', asValue],
    ['const parts = { Toast };', asValue],
    ['const created = createElement(Toast, { toast, onDismiss });', asValue],
    ['export { Toast };', asValue],
  ];
  const first = app.split('\n').length + 1;
  write('src/app/App.tsx', [app.replace(element, `${element}\n${element}`), ...extra.map(([code]) => code)].join('\n'));
  const doubled = app.slice(0, app.indexOf(element)).split('\n').length + 1;
  expectErrors(new RegExp(`App\\.tsx:${doubled} ${only}`),
    ...extra.map(([, message], i) => new RegExp(`App\\.tsx:${first + 1 + i} ${message}`)));
  // 1 つだけでも、繰り返しの中や return の式以外には置けない。
  write('src/app/App.tsx', app.replace(element, `{[1, 2].map(() => ${element})}`));
  expectErrors(new RegExp(`App\\.tsx:\\d+ ${only}`));
});

it('<Toast> の描画は App の return に直接 1 つだけ。複製・別名・map の中は 1 件ずつ単独でも落ち、正しい 1 つは通る（G-003、#121）', () => {
  mkdirSync(join(root, 'src/app'), { recursive: true });
  const element = '<Toast toast={toast} onDismiss={() => setToast(null)} />';
  const app = (body, before = '') => [
    'import { Toast, type ToastState } from "@/ui/components/Banner";',
    before,
    'export function App() {',
    '  const [toast, setToast] = useState<ToastState | null>(null);',
    `  return (<div>${body}</div>);`,
    '}',
  ].join('\n');

  // 正しい例: App の return に <Toast toast={toast}> が 1 つ。
  write('src/app/App.tsx', app(element));
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  // すり抜けの例（#121）。1 件ずつ単独で書いて、それぞれが落ちることを確かめる。
  const escapes = [
    ['複製', app(`${element}${element}`), /App\.tsx:5 <Toast>: 描画は App の return の JSX に直接 1 つだけ/],
    ['別名', app('<T toast={toast} onDismiss={() => setToast(null)} />', 'const T = Toast;'), /App\.tsx:2 Toast: 部品を値として持ち出せない/],
    ['map の中', app(`{[1, 2].map(() => ${element})}`), /App\.tsx:5 <Toast>: 描画は App の return の JSX に直接 1 つだけ/],
  ];
  for (const [name, source, message] of escapes) {
    write('src/app/App.tsx', source);
    const result = check();
    expect(result.status, `${name}: ${result.stdout}`).toBe(1);
    expect(result.stderr, name).toMatch(message);
  }
});

it('インラインエラーの role="alert" は要素単位の許可一覧（ファイル＋静的 className）だけ通す（ADR-036 §2.2(B)、G-003）', () => {
  mkdirSync(join(root, 'src/app'), { recursive: true });
  mkdirSync(join(root, 'src/features/frontmatter'), { recursive: true });
  write('src/app/App.tsx', 'export const T = () => <p className="title-error" role="alert">x</p>;');
  write('src/features/frontmatter/Metadata.tsx', 'export const M = () => <p className="metadata-error" role="alert">x</p>;');
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  write('src/app/App.tsx', [
    'export const T = () => <p className="title-error" role="alert">x</p>;',
    'export const U = () => <p className="other" role="alert">x</p>;',
    'export const V = () => <p className="title-error" role="status">x</p>;',
    'export const W = () => <p className={cls} role="alert">x</p>;',
  ].join('\n'));
  write('src/features/frontmatter/Metadata.tsx', 'export const M = () => <p className="title-error" role="alert">x</p>;');
  const stderr = expectErrors(
    /App\.tsx:2 role="alert": 許可一覧外/,
    /App\.tsx:3 role="status": 許可一覧外/,
    /App\.tsx:4 role="alert": 許可一覧外/,
    /Metadata\.tsx:1 role="alert": 許可一覧外/,
  );
  expect(stderr).not.toMatch(/App\.tsx:1 /);
});

it('ブラウザ E2E の壁時計・固定タイマー依存と、メインスレッドからの重い差分関数の直接呼び出しを検出する（G-005）', () => {
  mkdirSync(join(root, 'src/features/compare'), { recursive: true });
  mkdirSync(join(root, 'src/domain/document'), { recursive: true });

  // 正当な構成: Worker 起動 + 定義元・compare-worker.ts 内での利用 + type-only import
  write('src/domain/document/conflict-diff.ts', 'export function computeConflictDiff(a: string, b: string) { return a + b; }');
  write('src/domain/document/compare-view.ts', 'export function buildCompareModel(d: unknown) { return d; }');
  write('src/features/compare/compare-worker.ts', [
    'import { computeConflictDiff } from "@/domain/document/conflict-diff";',
    'import { buildCompareModel } from "@/domain/document/compare-view";',
    'export const run = (a: string, b: string) => buildCompareModel(computeConflictDiff(a, b));',
  ].join('\n'));
  write('src/features/compare/compute-compare.ts', [
    'export const w = () => new Worker(new URL("./compare-worker.ts", import.meta.url), { type: "module" });',
    'export const fallback = async (job: unknown) => (await import("./compare-worker")).runCompareJob(job);',
  ].join('\n'));
  write('src/features/compare/CompareView.tsx', 'import type { CompareModel } from "@/domain/document/compare-view"; export type M = CompareModel;');
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  // 違反ケース: e2e/ に壁時計・固定タイマー、src/ のメインスレッドから直接 import/呼び出し、Worker 起動の欠落
  write('e2e/sample.spec.ts', [
    'test("AC-A-1: 保存", async ({ page }) => {',
    '  const t = performance.now();',
    '  const d = Date.now();',
    '  const id = setInterval(() => {}, 16);',
    '  setTimeout(() => {}, 10);',
    '  await page.waitForTimeout(100);',
    '  return [t, d, id];',
    '});',
  ].join('\n'));
  write('src/features/compare/CompareView.tsx', [
    'import { computeConflictDiff } from "@/domain/document/conflict-diff";',
    'import { buildCompareModel } from "@/domain/document/compare-view";',
    'export const bad = (a: string, b: string) => buildCompareModel(computeConflictDiff(a, b));',
    'import { runCompareJob } from "./compare-worker"; export const bad2 = () => runCompareJob({});',
  ].join('\n'));
  write('src/features/compare/compute-compare.ts', 'export const w = () => null;');

  const stderr = expectErrors(
    /sample\.spec\.ts:2 performance\.now\(\): ブラウザ E2E で壁時計や固定タイマーに依存しない/,
    /sample\.spec\.ts:3 Date\.now\(\): ブラウザ E2E で壁時計や固定タイマーに依存しない/,
    /sample\.spec\.ts:4 setInterval\(\): ブラウザ E2E で壁時計や固定タイマーに依存しない/,
    /sample\.spec\.ts:5 setTimeout\(\): ブラウザ E2E で壁時計や固定タイマーに依存しない/,
    /sample\.spec\.ts:6 waitForTimeout\(\): ブラウザ E2E で壁時計や固定タイマーに依存しない/,
    /CompareView\.tsx:1 computeConflictDiff: 重い差分計算は compare-worker\.ts 経由/,
    /CompareView\.tsx:2 buildCompareModel: 重い差分計算は compare-worker\.ts 経由/,
    /CompareView\.tsx:3 buildCompareModel\(\): 重い差分計算は compare-worker\.ts 経由/,
    /CompareView\.tsx:3 computeConflictDiff\(\): 重い差分計算は compare-worker\.ts 経由/,
    /CompareView\.tsx:4 runCompareJob: 重い差分計算は compare-worker\.ts 経由/,
    /CompareView\.tsx:4 runCompareJob\(\): 重い差分計算は compare-worker\.ts 経由/,
    /compute-compare\.ts: compare-worker\.ts を type: "module" の Worker で起動していない/,
  );
  expect(stderr).not.toMatch(/^- src\/features\/compare\/compare-worker\.ts/m);
});

it('約 2 秒で消える静かな通知を、時計を止めずに・実時間で待って確かめる E2E を検出する（G-005、#107）', () => {
  write('e2e/fixtures.ts', 'export const srStatus = (page) => page.locator(\'.sr-only[role="status"]\');');
  write('e2e/sample.spec.ts', [
    'test("AC-A-1: 保存", async ({ app, page }) => {',
    '  await pauseClock(page);',
    '  await expect(app.statusCue).toBeVisible();',
    '  await page.clock.runFor(2000);',
    '  await expect(app.statusCue).toHaveCount(0);',
    '});',
  ].join('\n'));
  const ok = check();
  expect(ok.status, ok.stderr).toBe(0);

  write('e2e/sample.spec.ts', read('e2e/sample.spec.ts') + '\n' + [
    'test("例 1", async ({ app }) => { await expect(app.srStatus).toContainText("x"); });',
    'test("例 2", async ({ app, page }) => { await expect(app.statusCue).toBeVisible(); await pauseClock(page); });',
    'test("例 3", async ({ page }) => { await expect(page.locator(".topbar .status-cue")).toBeVisible(); });',
    'test("例 4", async ({ app, page }) => { await pauseClock(page); await expect(app.toast).toHaveCount(0, { timeout: 4000 }); });',
  ].join('\n'));
  const stderr = expectErrors(
    /sample\.spec\.ts:7 約 2 秒で消える通知は/,
    /sample\.spec\.ts:8 約 2 秒で消える通知は/,
    /sample\.spec\.ts:9 約 2 秒で消える通知は/,
    /sample\.spec\.ts:10 toHaveCount の timeout で/,
  );
  expect(stderr).not.toMatch(/sample\.spec\.ts:[1-6] /);
});

it('release.yml の出力先清掃・単一 exe 記録・旧版更新検証・公開直前 SHA-256 照合の欠落や改変を検出する（G-011 / G-013、#81）', () => {
  const file = '.github/workflows/release.yml';
  const orig = read(file);

  // 1) 清掃・更新検証・公開直前 verify の削除を検出
  write(
    file,
    orig
      .replace('run: node scripts/release-artifact.mjs clean', 'run: echo clean')
      .replace('run: node scripts/verify-nsis-upgrade.mjs', 'run: echo skip-upgrade')
      .replace('          node scripts/release-artifact.mjs verify\n          version=', '          echo skip-verify\n          version='),
  );
  expectErrors(
    /release\.yml#release: 必須ステップが無いか実行順が違う: node scripts\/release-artifact\.mjs clean/,
    /release\.yml#release: 必須ステップが無いか実行順が違う: node scripts\/verify-nsis-upgrade\.mjs/,
    /release\.yml#release: 出力先清掃（release-artifact\.mjs clean） ステップが 1 つではない/,
    /release\.yml#release: 旧版更新・データ保全検証（verify-nsis-upgrade\.mjs） ステップが 1 つではない/,
    /release\.yml#release: Release 公開ステップの先頭で node scripts\/release-artifact\.mjs verify を実行する/,
  );

  // 2) 更新検証の dry_run 除外や seed-only 緩和・INSTALLER_SHA256 付け外しを検出
  write(
    file,
    orig.replace(
      '      - name: 配布用 NSIS の更新とデータ保全を検証\n        env:\n',
      '      - name: 配布用 NSIS の更新とデータ保全を検証\n        if: ${{ !inputs.dry_run }}\n        env:\n          QUIET_NSIS_BASELINE_FALLBACK: seed-only\n',
    ).replace(
      '          INSTALLER_SHA256: ${{ steps.artifact.outputs.sha256 }}\n        run: node scripts/release-artifact.mjs verify',
      '          INSTALLER_SHA256: manual\n        run: node scripts/release-artifact.mjs verify',
    ),
  );
  expectErrors(
    /release\.yml#release: 旧版更新検証は dry_run を含め無条件で実行する/,
    /release\.yml#release: 旧版更新検証で QUIET_NSIS_BASELINE_FALLBACK を設定して実 v0\.1\.9 検証を緩和しない/,
    /release\.yml#release: tag 前 SHA-256 照合の env に記録した INSTALLER_PATH と INSTALLER_SHA256 が無い/,
  );
});
