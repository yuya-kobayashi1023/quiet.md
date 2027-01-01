import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  ARCHIVED_NOTE_NAME,
  BASELINE_ASSET,
  BASELINE_SHA256,
  BASELINE_VERSION,
  EXPECTED_MAIN_BINARY,
  ORIGINAL_NOTE_NAME,
  PINNED_NOTE_NAME,
  SEEDED_OPENED_AT,
  UNSAVED_DRAFT_CONTENT,
  assertSafeExecutionEnvironment,
  blake3Hex,
  hasProductionBootCompleted,
  loadProductionTauriConfig,
  runNsisUpgradeVerification,
  seedV019UserState,
  sha256Buffer,
  verifyCandidateInstaller,
  verifyInstalledExecutable,
  verifyPreservedStateOnDisk,
  versionMatchesExpected,
} from './verify-nsis-upgrade.mjs';

// すべてのテストは一時ディレクトリとモック依存だけで検証する。
// ローカルのホスト PC で NSIS インストーラを実行・インストールすることは一切ない。
let root;

function createRepoFixture(baseDir, { version = '0.2.1', identifier = 'com.quiet-md.app', installMode = 'currentUser' } = {}) {
  const tauriDir = join(baseDir, 'src-tauri');
  mkdirSync(tauriDir, { recursive: true });
  writeFileSync(
    join(tauriDir, 'tauri.conf.json'),
    JSON.stringify({
      productName: 'Quiet',
      version,
      identifier,
      bundle: { windows: { nsis: { installMode } } },
    }),
  );
  writeFileSync(
    join(tauriDir, 'tauri.e2e.conf.json'),
    JSON.stringify({ identifier: 'com.quiet-md.e2e' }),
  );
}

function createCandidateExe(baseDir, version = '0.2.1', content = 'candidate-nsis-binary-v0.2.1') {
  const nsisDir = join(baseDir, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
  mkdirSync(nsisDir, { recursive: true });
  const exePath = join(nsisDir, `Quiet_${version}_x64-setup.exe`);
  writeFileSync(exePath, content);
  return { nsisDir, exePath, sha256: sha256Buffer(Buffer.from(content)) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'quiet-nsis-verify-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('blake3Hex は公式テストベクタ（空・abc・1025 バイト複数チャンク）と一致する', () => {
  expect(blake3Hex('')).toBe('af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
  expect(blake3Hex('abc')).toBe('6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
  const multiChunk = Buffer.alloc(1025);
  for (let i = 0; i < 1025; i++) multiChunk[i] = i % 251;
  expect(blake3Hex(multiChunk)).toBe('d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444');
});

it('versionMatchesExpected は x.y.z と x.y.z.0 を許容し、異なる版を拒否する', () => {
  expect(versionMatchesExpected('0.1.9', '0.1.9')).toBe(true);
  expect(versionMatchesExpected('0.1.9.0', '0.1.9')).toBe(true);
  expect(versionMatchesExpected(' 0.2.1.0 ', '0.2.1')).toBe(true);
  expect(versionMatchesExpected('0.1.9.0', '0.2.1')).toBe(false);
  expect(versionMatchesExpected('0.2.1.1', '0.2.1')).toBe(false);
  expect(versionMatchesExpected('', '0.2.1')).toBe(false);
  expect(versionMatchesExpected(undefined, '0.2.1')).toBe(false);
});

it('hasProductionBootCompleted は新版キー移行と前回 Workspace の openedAt 更新の両方が揃ったときだけ true を返す', () => {
  const ws = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\ws';
  const base = {
    theme: 'dark',
    workspaces: [{ path: ws, name: 'ws', openedAt: SEEDED_OPENED_AT }],
  };
  expect(hasProductionBootCompleted(base, ws)).toBe(false);
  expect(hasProductionBootCompleted({ ...base, focusMode: false, typewriterMode: false, zenMode: false }, ws)).toBe(false);
  expect(
    hasProductionBootCompleted(
      {
        ...base,
        focusMode: false,
        typewriterMode: false,
        zenMode: false,
        workspaces: [{ path: 'C:\\other', name: 'other', openedAt: SEEDED_OPENED_AT + 5000 }],
      },
      ws,
    ),
  ).toBe(false);
  expect(
    hasProductionBootCompleted(
      {
        ...base,
        focusMode: false,
        typewriterMode: false,
        zenMode: false,
        workspaces: [{ path: ws.toLowerCase(), name: 'ws', openedAt: SEEDED_OPENED_AT + 5000 }],
      },
      ws,
    ),
  ).toBe(true);
});

it('ホスト PC 保護ガードは隔離 CI VM（win32 + GITHUB_ACTIONS + QUIET_ALLOW_NSIS_INSTALL）以外を拒否する', () => {
  expect(() => assertSafeExecutionEnvironment({ platform: 'linux', env: { GITHUB_ACTIONS: 'true', QUIET_ALLOW_NSIS_INSTALL: '1' } }))
    .toThrow(/Windows 専用/);
  expect(() => assertSafeExecutionEnvironment({ platform: 'win32', env: { QUIET_ALLOW_NSIS_INSTALL: '1' } }))
    .toThrow(/ホスト PC 保護/);
  expect(() => assertSafeExecutionEnvironment({ platform: 'win32', env: { GITHUB_ACTIONS: 'true' } }))
    .toThrow(/ホスト PC 保護/);
  expect(() => assertSafeExecutionEnvironment({ platform: 'win32', env: { GITHUB_ACTIONS: 'true', QUIET_ALLOW_NSIS_INSTALL: '1' } }))
    .not.toThrow();
});

it('本番識別子と E2E 識別子の衝突・版不一致・installMode 違いを検出する', () => {
  createRepoFixture(root, { version: '0.2.1', identifier: 'com.quiet-md.app' });
  expect(loadProductionTauriConfig(root, '0.2.1')).toEqual({
    productName: 'Quiet',
    identifier: 'com.quiet-md.app',
    version: '0.2.1',
    installMode: 'currentUser',
  });
  expect(() => loadProductionTauriConfig(root, '0.2.2')).toThrow(/version/);

  createRepoFixture(root, { version: '0.2.1', identifier: 'com.quiet-md.e2e' });
  expect(() => loadProductionTauriConfig(root, '0.2.1')).toThrow(/E2E 用 identifier と衝突/);

  createRepoFixture(root, { version: '0.2.1', identifier: 'com.quiet-md.app', installMode: 'perMachine' });
  expect(() => loadProductionTauriConfig(root, '0.2.1')).toThrow(/currentUser ではない/);
});

it('verifyCandidateInstaller は単一 exe と SHA-256 の一致を強制し、複数 exe・版違い・1 ビット改変を止める', () => {
  const { nsisDir, exePath, sha256 } = createCandidateExe(root, '0.2.1', 'installer-bytes');
  expect(verifyCandidateInstaller({ installerPath: exePath, expectedSha256: sha256, expectedVersion: '0.2.1' }).sha256)
    .toBe(sha256);

  // 1 ビット改変（SHA-256 不一致）
  const flipped = (sha256[0] === '0' ? '1' : '0') + sha256.slice(1);
  expect(() => verifyCandidateInstaller({ installerPath: exePath, expectedSha256: flipped, expectedVersion: '0.2.1' }))
    .toThrow(/SHA-256 が記録と一致しない/);

  // 版違い
  expect(() => verifyCandidateInstaller({ installerPath: exePath, expectedSha256: sha256, expectedVersion: '0.2.2' }))
    .toThrow(/想定と違う/);

  // 古いキャッシュ exe が混入（2 本）
  writeFileSync(join(nsisDir, 'Quiet_0.1.9_x64-setup.exe'), 'stale');
  expect(() => verifyCandidateInstaller({ installerPath: exePath, expectedSha256: sha256, expectedVersion: '0.2.1' }))
    .toThrow(/1 本ではない（2 本/);
});

it('v0.1.9 互換データの配置と照合は UTF-8 BOM + CRLF・設定・メタデータ・recovery の改変や欠損を検出する', () => {
  const appDataRoot = join(root, 'roaming');
  const localAppDataRoot = join(root, 'local');
  const workspaceRoot = join(root, 'workspace');

  const seeded = seedV019UserState({
    appDataRoot,
    localAppDataRoot,
    identifier: 'com.quiet-md.app',
    workspaceRoot,
  });

  // 本番識別子配下に配置されている（E2E 識別子ではない）
  expect(seeded.prodAppData).toBe(join(appDataRoot, 'com.quiet-md.app'));
  expect(seeded.recoveryFilePath).toBe(join(appDataRoot, 'com.quiet-md.app', 'recovery', `${blake3Hex(seeded.notePath)}.json`));
  expect(verifyPreservedStateOnDisk(seeded).noteSha256).toBe(seeded.expected.noteSha256);

  // 起動後に新版の既定値キーが増えても、v0.1.9 引き継ぎ項目が保たれていれば strictSettingsEquality: false で通る
  const mergedSettings = { ...seeded.expected.settings, focusMode: false, typewriterMode: false, zenMode: false };
  writeFileSync(seeded.settingsPath, JSON.stringify(mergedSettings, null, 2));
  expect(() => verifyPreservedStateOnDisk(seeded, { strictSettingsEquality: true })).toThrow(/settings\.json/);
  expect(verifyPreservedStateOnDisk(seeded, { strictSettingsEquality: false }).noteSha256).toBe(seeded.expected.noteSha256);

  // テーマが変わった場合は起動後チェックでも止める
  writeFileSync(seeded.settingsPath, JSON.stringify({ ...mergedSettings, theme: 'light' }, null, 2));
  expect(() => verifyPreservedStateOnDisk(seeded, { strictSettingsEquality: false })).toThrow(/theme/);
  writeFileSync(seeded.settingsPath, JSON.stringify(seeded.expected.settings, null, 2));

  // BOM が失われた場合を検出
  const withoutBom = readFileSync(seeded.notePath).subarray(3);
  writeFileSync(seeded.notePath, withoutBom);
  expect(() => verifyPreservedStateOnDisk(seeded)).toThrow(/SHA-256 が変化した/);

  // 同じ内容で CRLF が LF へ変換された場合も検出
  const seeded2 = seedV019UserState({
    appDataRoot,
    localAppDataRoot,
    identifier: 'com.quiet-md.app',
    workspaceRoot: join(root, 'workspace-2'),
  });
  const lfBytes = Buffer.from(readFileSync(seeded2.notePath).toString('utf8').replaceAll('\r\n', '\n'), 'utf8');
  writeFileSync(seeded2.notePath, lfBytes);
  expect(() => verifyPreservedStateOnDisk(seeded2)).toThrow(/SHA-256 が変化した/);

  // recovery snapshot 欠損を検出
  const seeded3 = seedV019UserState({
    appDataRoot,
    localAppDataRoot,
    identifier: 'com.quiet-md.app',
    workspaceRoot: join(root, 'workspace-3'),
  });
  rmSync(seeded3.recoveryFilePath);
  expect(() => verifyPreservedStateOnDisk(seeded3)).toThrow(/recovery.*失われた/);
});

it('runNsisUpgradeVerification は v0.1.9 導入→データ配置→上書き更新→版・データ照合→起動確認→候補再照合を通して実行する', async () => {
  createRepoFixture(root, { version: '0.2.1' });
  const { exePath, sha256 } = createCandidateExe(root, '0.2.1', 'candidate-v0.2.1');
  const appDataRoot = join(root, 'roaming');
  const localAppDataRoot = join(root, 'local');
  const summaryPath = join(root, 'summary.md');
  const installedExePath = join(localAppDataRoot, 'Quiet', EXPECTED_MAIN_BINARY);

  const events = [];
  let installedVersion = null;

  const result = await runNsisUpgradeVerification(
    {
      repoRoot: root,
      expectedVersion: '0.2.1',
      installerPath: exePath,
      expectedSha256: sha256,
      appDataRoot,
      localAppDataRoot,
      repo: 'yuya-kobayashi1023/quiet.md',
    },
    {
      platform: 'win32',
      env: {
        GITHUB_ACTIONS: 'true',
        QUIET_ALLOW_NSIS_INSTALL: '1',
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      downloadBaseline: ({ destDir, asset }) => {
        events.push(`download:${asset}`);
        mkdirSync(destDir, { recursive: true });
        const baselineFile = join(destDir, asset);
        writeFileSync(baselineFile, 'mock-v0.1.9-installer');
        return baselineFile;
      },
      // 偽の旧版 exe の代わりに、実際の固定 SHA-256 検証も別テストで確かめつつここでは実行順を検証するため
      // baseline ではなく一時的に seed-only を使わず、本テストではまず SHA-256 不一致停止を確認してから
      // 下のテストで実インストール完了経路を網羅する。
      runInstaller: () => {
        events.push('install-should-not-run');
      },
      readVersionInfo: () => ({ ProductVersion: installedVersion, FileVersion: `${installedVersion}.0` }),
      terminateExisting: () => {},
      launchAndVerifyApp: async () => ({ runningExecutablePath: installedExePath, uiVerified: true }),
      log: () => {},
    },
  ).catch((err) => err);

  // 固定 BASELINE_SHA256 と違う偽の v0.1.9 は実行前に必ず拒否される。
  expect(result).toBeInstanceOf(Error);
  expect(result.message).toMatch(new RegExp(BASELINE_SHA256));
  expect(events).toEqual([`download:${BASELINE_ASSET}`]);

  // 旧版が取得できない場合、既定（require）は fail-closed で止まる。
  await expect(
    runNsisUpgradeVerification(
      {
        repoRoot: root,
        expectedVersion: '0.2.1',
        installerPath: exePath,
        expectedSha256: sha256,
        appDataRoot,
        localAppDataRoot,
      },
      {
        platform: 'win32',
        env: { GITHUB_ACTIONS: 'true', QUIET_ALLOW_NSIS_INSTALL: '1' },
        downloadBaseline: () => {
          throw new Error('network unreachable');
        },
        runInstaller: () => {},
        readVersionInfo: () => ({ ProductVersion: '0.2.1', FileVersion: '0.2.1.0' }),
        terminateExisting: () => {},
        launchAndVerifyApp: async () => ({ runningExecutablePath: installedExePath, uiVerified: true }),
        log: () => {},
      },
    ),
  ).rejects.toThrow(/fail-closed/);

  // 明示的な seed-only フォールバック時は v0.1.9 互換 AppData 配置 + 候補更新 + 実アプリ検証 + 候補再照合まで通る。
  const runEvents = [];
  const summary = await runNsisUpgradeVerification(
    {
      repoRoot: root,
      expectedVersion: '0.2.1',
      installerPath: exePath,
      expectedSha256: sha256,
      appDataRoot,
      localAppDataRoot,
      baselineFallback: 'seed-only',
    },
    {
      platform: 'win32',
      env: {
        GITHUB_ACTIONS: 'true',
        QUIET_ALLOW_NSIS_INSTALL: '1',
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      downloadBaseline: () => {
        runEvents.push('download-missing');
        throw new Error('release not available');
      },
      runInstaller: (pathArg) => {
        runEvents.push(`install:${pathArg}`);
        mkdirSync(join(localAppDataRoot, 'Quiet'), { recursive: true });
        writeFileSync(installedExePath, 'upgraded-quiet-md-binary-0.2.1');
        installedVersion = '0.2.1';
      },
      readVersionInfo: () => ({ ProductVersion: installedVersion, FileVersion: `${installedVersion}.0` }),
      terminateExisting: (p) => runEvents.push(`terminate:${p}`),
      launchAndVerifyApp: async ({ seeded }) => {
        runEvents.push('launch-verify');
        // 起動時点の本番 AppData と原本・控えが期待どおりであることを確認
        expect(existsSync(seeded.settingsPath)).toBe(true);
        expect(existsSync(seeded.recoveryFilePath)).toBe(true);
        expect(JSON.parse(readFileSync(seeded.recoveryFilePath, 'utf8')).content).toBe(UNSAVED_DRAFT_CONTENT);
        expect(JSON.parse(readFileSync(seeded.metadataPath, 'utf8'))).toEqual({
          version: 1,
          pinned: [PINNED_NOTE_NAME],
          archived: [ARCHIVED_NOTE_NAME],
          lastOpened: ORIGINAL_NOTE_NAME,
          expandedFolders: [],
        });
        verifyPreservedStateOnDisk(seeded, { strictSettingsEquality: false });
        return { runningExecutablePath: installedExePath, uiVerified: true };
      },
      log: () => {},
    },
  );

  expect(summary.candidateSha256).toBe(sha256);
  expect(summary.identifier).toBe('com.quiet-md.app');
  expect(summary.baselineInstalled).toBe(false);
  expect(summary.installedVersion).toBe('0.2.1');
  expect(runEvents).toContain('launch-verify');
  expect(runEvents.at(-1)).toBe(`terminate:${installedExePath}`);
  expect(readFileSync(summaryPath, 'utf8')).toContain(sha256);
});

it('上書き更新で実行ファイルの版が上がらない・原本が壊れる・検証後に候補 exe が差し替わると失敗する', async () => {
  createRepoFixture(root, { version: '0.2.1' });
  const { exePath, sha256 } = createCandidateExe(root, '0.2.1', 'candidate-v0.2.1');
  const appDataRoot = join(root, 'roaming');
  const localAppDataRoot = join(root, 'local');
  const installedExePath = join(localAppDataRoot, 'Quiet', EXPECTED_MAIN_BINARY);

  // 1) 更新後の FileVersion / ProductVersion が 0.1.9 のままなら止める
  mkdirSync(join(localAppDataRoot, 'Quiet'), { recursive: true });
  writeFileSync(installedExePath, 'still-0.1.9');
  expect(() =>
    verifyInstalledExecutable({
      installedExePath,
      expectedVersion: '0.2.1',
      readVersionInfo: () => ({ ProductVersion: BASELINE_VERSION, FileVersion: `${BASELINE_VERSION}.0` }),
    }),
  ).toThrow(/版が一致しない/);

  // 2) 起動確認のあとに候補 exe が 1 バイトでも書き換わったら止める
  await expect(
    runNsisUpgradeVerification(
      {
        repoRoot: root,
        expectedVersion: '0.2.1',
        installerPath: exePath,
        expectedSha256: sha256,
        appDataRoot,
        localAppDataRoot,
        baselineFallback: 'seed-only',
      },
      {
        platform: 'win32',
        env: { GITHUB_ACTIONS: 'true', QUIET_ALLOW_NSIS_INSTALL: '1' },
        downloadBaseline: () => {
          throw new Error('offline');
        },
        runInstaller: () => {
          writeFileSync(installedExePath, 'upgraded-0.2.1');
        },
        readVersionInfo: () => ({ ProductVersion: '0.2.1', FileVersion: '0.2.1.0' }),
        terminateExisting: () => {},
        launchAndVerifyApp: async () => {
          // 検証中に候補インストーラが差し替わった状況を模擬
          writeFileSync(exePath, 'tampered-candidate-after-verify');
          return { runningExecutablePath: installedExePath, uiVerified: true };
        },
        log: () => {},
      },
    ),
  ).rejects.toThrow(/SHA-256 が記録と一致しない/);

  // 3) 起動検証が例外を投げても finally で terminateExisting が必ず呼ばれる
  writeFileSync(exePath, 'candidate-v0.2.1');
  let terminatedCount = 0;
  await expect(
    runNsisUpgradeVerification(
      {
        repoRoot: root,
        expectedVersion: '0.2.1',
        installerPath: exePath,
        expectedSha256: sha256,
        appDataRoot,
        localAppDataRoot,
        baselineFallback: 'seed-only',
      },
      {
        platform: 'win32',
        env: { GITHUB_ACTIONS: 'true', QUIET_ALLOW_NSIS_INSTALL: '1' },
        downloadBaseline: () => {
          throw new Error('offline');
        },
        runInstaller: () => {
          writeFileSync(installedExePath, 'upgraded-0.2.1');
        },
        readVersionInfo: () => ({ ProductVersion: '0.2.1', FileVersion: '0.2.1.0' }),
        terminateExisting: () => {
          terminatedCount += 1;
        },
        launchAndVerifyApp: async () => {
          throw new Error('CDP timeout');
        },
        log: () => {},
      },
    ),
  ).rejects.toThrow(/CDP timeout/);
  expect(terminatedCount).toBeGreaterThanOrEqual(3);
});
