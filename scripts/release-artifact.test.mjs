import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parse } from 'yaml';

// 一時ディレクトリを作業場所にして実際のスクリプトを呼ぶ。exe は中身が文字列の偽物で、起動しない。
const SCRIPT = resolve('scripts/release-artifact.mjs');
const DIR = 'src-tauri/target/release/bundle/nsis';
const CURRENT = 'Quiet_1.2.3_x64-setup.exe';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

let root;
const put = (name, text) => {
  mkdirSync(join(root, DIR), { recursive: true });
  writeFileSync(join(root, DIR, name), text);
};
const run = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], {
  cwd: root,
  encoding: 'utf8',
  env: { ...process.env, GITHUB_OUTPUT: join(root, 'output'), GITHUB_STEP_SUMMARY: join(root, 'summary'), ...env },
});
const verify = (hash, name = CURRENT) => run(['verify'], { INSTALLER_PATH: `${DIR}/${name}`, INSTALLER_SHA256: hash });
const expectStop = (result, pattern) => {
  expect(result.status, result.stdout).toBe(1);
  expect(result.stderr).toMatch(pattern);
};

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'quiet-release-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('clean は前回の成果物を消し、出力先が無くても空のディレクトリを作る', () => {
  expect(run(['clean']).status).toBe(0);
  expect(readdirSync(join(root, DIR))).toEqual([]);
  put('Quiet_1.2.2_x64-setup.exe', 'old');
  put(CURRENT, 'old build of the same version');
  expect(run(['clean']).status).toBe(0);
  expect(readdirSync(join(root, DIR))).toEqual([]);
});

it('record は 1 本だけの exe の SHA-256 を記録し、verify はその値で通る', () => {
  put(CURRENT, 'new');
  const result = run(['record', '1.2.3']);
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(root, 'output'), 'utf8')).toBe(`path=${DIR}/${CURRENT}\nsha256=${sha256('new')}\n`);
  expect(readFileSync(join(root, 'summary'), 'utf8')).toContain(sha256('new'));
  const verified = verify(sha256('new'));
  expect(verified.status, verified.stderr).toBe(0);
});

it('古い成果物が混じっていたら record で止め、何も記録しない', () => {
  put('Quiet_1.2.2_x64-setup.exe', 'old');
  put(CURRENT, 'new');
  expectStop(run(['record', '1.2.3']), /1 本ではない（2 本.*Quiet_1\.2\.2/);
  expect(existsSync(join(root, 'output'))).toBe(false);
});

it('exe が 0 本なら、出力先の有無によらず record で止める', () => {
  expectStop(run(['record', '1.2.3']), /0 本/);
  put('readme.txt', 'not an installer');
  expectStop(run(['record', '1.2.3']), /0 本/);
});

it('1 本でも今回の版でなければ record で止める', () => {
  put('Quiet_1.2.2_x64-setup.exe', 'old');
  expectStop(run(['record', '1.2.3']), /想定と違う/);
});

it('記録した後に中身が変わったら verify で止める', () => {
  put(CURRENT, 'new');
  expect(run(['record', '1.2.3']).status).toBe(0);
  put(CURRENT, 'rebuilt');
  expectStop(verify(sha256('new')), /SHA-256 が記録と違う/);
});

it('記録した後に exe が増える・消えると verify で止める', () => {
  put(CURRENT, 'new');
  put('Quiet_1.2.2_x64-setup.exe', 'old');
  expectStop(verify(sha256('new')), /2 本/);
  rmSync(join(root, DIR), { recursive: true });
  expectStop(verify(sha256('new')), /0 本/);
});

it('記録した値が渡っていなければ verify で止める', () => {
  put(CURRENT, 'new');
  expectStop(verify(''), /INSTALLER_SHA256/);
  expectStop(run(['verify'], { INSTALLER_PATH: '', INSTALLER_SHA256: sha256('new') }), /INSTALLER_PATH/);
});

// スクリプトが正しくても、release.yml から外れる・順序が変わると効かない。
it('release.yml は空にしてビルドし、記録した exe だけを照合の直後に公開する', () => {
  const workflow = parse(readFileSync('.github/workflows/release.yml', 'utf8'));
  // 複数行の run の途中で失敗しても止まるよう、-eo pipefail が付く bash を使う。
  expect(workflow.defaults.run.shell).toBe('bash');
  const { steps } = workflow.jobs.release;
  for (const step of steps) expect([step.name, step['continue-on-error'], step.shell]).toEqual([step.name, undefined, undefined]);
  const only = (text) => {
    const found = steps.filter((step) => step.run?.includes(text));
    expect(found, text).toHaveLength(1);
    return steps.indexOf(found[0]);
  };

  const build = only('npm run tauri:build');
  expect(steps[build - 1]).toMatchObject({ run: 'node scripts/release-artifact.mjs clean' });
  expect(steps[build + 1]).toMatchObject({
    id: 'artifact',
    run: 'node scripts/release-artifact.mjs record "${{ steps.bump.outputs.version }}"',
  });

  const recorded = {
    INSTALLER_PATH: '${{ steps.artifact.outputs.path }}',
    INSTALLER_SHA256: '${{ steps.artifact.outputs.sha256 }}',
  };
  const upgrade = only('node scripts/verify-nsis-upgrade.mjs');
  expect(steps[upgrade]).toMatchObject({
    run: 'node scripts/verify-nsis-upgrade.mjs',
    env: {
      ...recorded,
      EXPECTED_VERSION: '${{ steps.bump.outputs.version }}',
      GH_TOKEN: '${{ github.token }}',
      QUIET_ALLOW_NSIS_INSTALL: '1',
    },
  });
  const tag = only('git push');
  expect(steps[tag - 1]).toMatchObject({ run: 'node scripts/release-artifact.mjs verify', env: recorded });
  for (const i of [build - 1, build, build + 1, upgrade, tag - 1]) expect(steps[i].if).toBeUndefined();

  // 記録 → 更新検証 → 照合 → tag → 公開の順で、tag と公開は dry_run では動かさない。
  const publishIndex = only('gh release');
  expect(build + 1).toBeLessThan(upgrade);
  expect(upgrade).toBeLessThan(tag - 1);
  expect(tag).toBeLessThan(publishIndex);
  for (const i of [tag, publishIndex]) expect(steps[i].if).toBe('${{ !inputs.dry_run }}');

  const publish = steps[publishIndex];
  expect(publish.env).toMatchObject(recorded);
  const lines = publish.run.trim().split('\n');
  expect(lines[0]).toBe('node scripts/release-artifact.mjs verify');
  expect(lines.at(-1).trim()).toBe('"$INSTALLER_PATH"');
  expect(publish.run).not.toMatch(/\.exe|set \+e/);
});

it('release.yml は tag の ref を明示して push し、リモートに同名の tag があれば公開前に止まる', () => {
  const { steps } = parse(readFileSync('.github/workflows/release.yml', 'utf8')).jobs.release;
  const pushes = steps.flatMap((step) => (step.run ?? '').split('\n')).map((line) => line.trim())
    .filter((line) => !line.startsWith('#') && line.includes('git push'));
  expect(pushes).toEqual([
    'git push origin "refs/tags/v$version"',
    'git push --atomic origin "HEAD:${{ github.ref_name }}" "refs/tags/v$version"',
  ]);
});
