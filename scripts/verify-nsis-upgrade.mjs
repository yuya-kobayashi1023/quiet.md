#!/usr/bin/env node
// 隔離された Windows CI ランナー（release.yml）上で、配布用 NSIS インストーラによる
// 旧版（v0.1.9）からの同一ユーザー上書き更新とデータ保全・公開対象の同一性を検証する（G-011 / G-013）。
//
// 安全制約:
//   ローカルのホスト PC では絶対に実行しない。実際のインストール・起動は
//   win32 + GITHUB_ACTIONS=true + QUIET_ALLOW_NSIS_INSTALL=1 が揃った隔離 VM のみで許可する。
//   ローカルで動かすのは本モジュールの純粋ロジック・モック実行の単体テスト（verify-nsis-upgrade.test.mjs）のみ。

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASELINE_VERSION = '0.1.9';
export const BASELINE_TAG = 'v0.1.9';
export const BASELINE_ASSET = 'Quiet_0.1.9_x64-setup.exe';
// GitHub Release v0.1.9 の Quiet_0.1.9_x64-setup.exe（docs/nsis-upgrade-check.md と同じ固定 digest）。
export const BASELINE_SHA256 = '2e19177638218f6bd591fdba951093d273702e9bebe9838eedd6e1a4a206375e';
export const EXPECTED_MAIN_BINARY = 'quiet-md.exe';
export const DEFAULT_CDP_PORT = 9224;
export const ORIGINAL_NOTE_NAME = '本文.md';
export const PINNED_NOTE_NAME = 'ピン.md';
export const ARCHIVED_NOTE_NAME = '保管.md';
export const ORIGINAL_NOTE_BODY = '# 日本語タイトル\r\n\r\n原本の本文です。\r\n2行目\r\n';
export const UNSAVED_DRAFT_MARKER = 'NSIS更新前の未保存下書き';
export const UNSAVED_DRAFT_CONTENT = `# 日本語タイトル\n\n原本の本文です。\n2行目\n${UNSAVED_DRAFT_MARKER}`;

const APP_URL_RE = /^https?:\/\/tauri\.localhost\//;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

// --- BLAKE3（Rust 側 settings::recovery_path の blake3::hash と同一のキー生成） ---
const BLAKE3_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const FLAG_CHUNK_START = 1;
const FLAG_CHUNK_END = 2;
const FLAG_PARENT = 4;
const FLAG_ROOT = 8;

function rotr32(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function blake3G(state, a, b, c, d, mx, my) {
  state[a] = (state[a] + state[b] + mx) >>> 0;
  state[d] = rotr32(state[d] ^ state[a], 16);
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotr32(state[b] ^ state[c], 12);
  state[a] = (state[a] + state[b] + my) >>> 0;
  state[d] = rotr32(state[d] ^ state[a], 8);
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotr32(state[b] ^ state[c], 7);
}

function blake3Compress(cv, blockWords, counter, blockLen, flags) {
  const state = new Uint32Array([
    cv[0], cv[1], cv[2], cv[3],
    cv[4], cv[5], cv[6], cv[7],
    BLAKE3_IV[0], BLAKE3_IV[1], BLAKE3_IV[2], BLAKE3_IV[3],
    counter >>> 0, Math.floor(counter / 0x100000000) >>> 0, blockLen >>> 0, flags >>> 0,
  ]);
  let m = Uint32Array.from(blockWords);
  for (let round = 0; round < 7; round++) {
    blake3G(state, 0, 4, 8, 12, m[0], m[1]);
    blake3G(state, 1, 5, 9, 13, m[2], m[3]);
    blake3G(state, 2, 6, 10, 14, m[4], m[5]);
    blake3G(state, 3, 7, 11, 15, m[6], m[7]);
    blake3G(state, 0, 5, 10, 15, m[8], m[9]);
    blake3G(state, 1, 6, 11, 12, m[10], m[11]);
    blake3G(state, 2, 7, 8, 13, m[12], m[13]);
    blake3G(state, 3, 4, 9, 14, m[14], m[15]);
    if (round < 6) {
      const next = new Uint32Array(16);
      for (let i = 0; i < 16; i++) next[i] = m[MSG_PERMUTATION[i]];
      m = next;
    }
  }
  for (let i = 0; i < 8; i++) {
    state[i] = (state[i] ^ state[i + 8]) >>> 0;
    state[i + 8] = (state[i + 8] ^ cv[i]) >>> 0;
  }
  return state;
}

function bytesToWordsLE(bytes) {
  const words = new Uint32Array(16);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < 16; i++) {
    words[i] = view.getUint32(i * 4, true);
  }
  return words;
}

function compressChunk(chunkBytes, chunkCounter, isRoot) {
  let cv = Uint32Array.from(BLAKE3_IV);
  const totalBlocks = Math.max(1, Math.ceil(chunkBytes.length / 64));
  for (let b = 0; b < totalBlocks; b++) {
    const start = b * 64;
    const end = Math.min(start + 64, chunkBytes.length);
    const block = new Uint8Array(64);
    block.set(chunkBytes.subarray(start, end));
    let flags = 0;
    if (b === 0) flags |= FLAG_CHUNK_START;
    if (b === totalBlocks - 1) {
      flags |= FLAG_CHUNK_END;
      if (isRoot) flags |= FLAG_ROOT;
    }
    const out = blake3Compress(cv, bytesToWordsLE(block), chunkCounter, end - start, flags);
    cv = out.subarray(0, 8);
  }
  return cv;
}

/** 任意のバイト列 / UTF-8 文字列の BLAKE3 ハッシュ（64 文字小文字 hex）を返す。 */
export function blake3Hex(input) {
  const data = typeof input === 'string' ? Buffer.from(input, 'utf8') : Uint8Array.from(input);
  if (data.length <= 1024) {
    return wordsToHexLE(compressChunk(data, 0, true));
  }
  const stack = [];
  let chunkCounter = 0;
  for (let offset = 0; offset < data.length; offset += 1024) {
    const chunk = data.subarray(offset, Math.min(offset + 1024, data.length));
    let cv = compressChunk(chunk, chunkCounter, false);
    chunkCounter += 1;
    let totalChunks = chunkCounter;
    const isLastChunk = offset + 1024 >= data.length;
    while (!isLastChunk && (totalChunks & 1) === 0) {
      const left = stack.pop();
      const parentWords = new Uint32Array(16);
      parentWords.set(left, 0);
      parentWords.set(cv, 8);
      cv = blake3Compress(BLAKE3_IV, parentWords, 0, 64, FLAG_PARENT).subarray(0, 8);
      totalChunks >>>= 1;
    }
    stack.push(cv);
  }
  while (stack.length > 1) {
    const right = stack.pop();
    const left = stack.pop();
    const parentWords = new Uint32Array(16);
    parentWords.set(left, 0);
    parentWords.set(right, 8);
    const flags = FLAG_PARENT | (stack.length === 0 ? FLAG_ROOT : 0);
    stack.push(blake3Compress(BLAKE3_IV, parentWords, 0, 64, flags).subarray(0, 8));
  }
  return wordsToHexLE(stack[0]);
}

function wordsToHexLE(words) {
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32LE(words[i], i * 4);
  return out.toString('hex');
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

export function normalizePathKey(p) {
  return p.replace(/\\/g, '/').toLowerCase();
}

/** Windows PE の FileVersion / ProductVersion（例: 0.2.1.0 や 0.2.1）が期待版と一致するか。 */
export function versionMatchesExpected(versionString, expectedVersion) {
  if (typeof versionString !== 'string') return false;
  const trimmed = versionString.trim();
  if (!trimmed) return false;
  return trimmed === expectedVersion || trimmed === `${expectedVersion}.0`;
}

/** 隔離 CI VM 以外（開発者のホスト PC 等）での実 NSIS インストールを拒否する。 */
export function assertSafeExecutionEnvironment({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') {
    throw new Error(`NSIS 更新検証は Windows 専用（現在: ${platform}）`);
  }
  if (env.GITHUB_ACTIONS !== 'true' || env.QUIET_ALLOW_NSIS_INSTALL !== '1') {
    throw new Error(
      'ホスト PC 保護のため実 NSIS インストールを拒否した（GITHUB_ACTIONS=true と QUIET_ALLOW_NSIS_INSTALL=1 が揃う隔離 CI VM でのみ実行可）',
    );
  }
}

/** tauri.conf.json / tauri.e2e.conf.json を読み、本番識別子と NSIS 設定を検証する。 */
export function loadProductionTauriConfig(repoRoot, expectedVersion) {
  const prodPath = join(repoRoot, 'src-tauri', 'tauri.conf.json');
  const e2ePath = join(repoRoot, 'src-tauri', 'tauri.e2e.conf.json');
  const prod = JSON.parse(readFileSync(prodPath, 'utf8'));
  const e2e = existsSync(e2ePath) ? JSON.parse(readFileSync(e2ePath, 'utf8')) : null;

  const productName = prod.productName;
  const identifier = prod.identifier;
  const version = prod.version;
  const installMode = prod.bundle?.windows?.nsis?.installMode;

  if (!productName || typeof productName !== 'string') {
    throw new Error('src-tauri/tauri.conf.json の productName が読めない');
  }
  if (!identifier || typeof identifier !== 'string') {
    throw new Error('src-tauri/tauri.conf.json の identifier が読めない');
  }
  if (e2e?.identifier && identifier === e2e.identifier) {
    throw new Error(`本番 identifier（${identifier}）が E2E 用 identifier と衝突している`);
  }
  if (identifier.includes('.e2e')) {
    throw new Error(`本番 identifier が E2E 用になっている（${identifier}）`);
  }
  if (installMode !== 'currentUser') {
    throw new Error(`NSIS installMode が currentUser ではない（実際: ${installMode}）`);
  }
  if (expectedVersion && version !== expectedVersion) {
    throw new Error(`src-tauri/tauri.conf.json の version（${version}）が期待版（${expectedVersion}）と一致しない`);
  }

  return { productName, identifier, version, installMode };
}

/** 候補 NSIS exe が「期待版の 1 本だけ」であり、SHA-256 が記録値と一致することを確かめる。 */
export function verifyCandidateInstaller({ installerPath, expectedSha256, expectedVersion, productName = 'Quiet' }) {
  if (!installerPath || typeof installerPath !== 'string') {
    throw new Error('INSTALLER_PATH が指定されていない');
  }
  if (!SHA256_RE.test(expectedSha256 ?? '')) {
    throw new Error(`INSTALLER_SHA256 が 64 桁の hex ではない（実際: ${expectedSha256 ?? '(未設定)'}）`);
  }
  if (!SEMVER_RE.test(expectedVersion ?? '')) {
    throw new Error(`EXPECTED_VERSION が x.y.z 形式ではない（実際: ${expectedVersion ?? '(未設定)'}）`);
  }
  const absInstaller = resolve(installerPath);
  if (!existsSync(absInstaller)) {
    throw new Error(`候補インストーラが存在しない: ${absInstaller}`);
  }
  const bundleDir = dirname(absInstaller);
  const exes = readdirSync(bundleDir).filter((name) => /\.exe$/i.test(name));
  if (exes.length !== 1) {
    throw new Error(`${bundleDir} の exe が 1 本ではない（${exes.length} 本: ${exes.join(', ') || 'なし'}）`);
  }
  const expectedName = `${productName}_${expectedVersion}_x64-setup.exe`;
  if (exes[0] !== expectedName || basename(absInstaller) !== expectedName) {
    throw new Error(`候補インストーラ名が想定と違う（想定 ${expectedName}、実際 ${exes[0]}）`);
  }
  const actualSha256 = sha256File(absInstaller);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`候補インストーラの SHA-256 が記録と一致しない（記録 ${expectedSha256}、実際 ${actualSha256}）`);
  }
  return { absInstaller, sha256: actualSha256, fileName: expectedName };
}

/** v0.1.9 互換の Workspace（BOM + CRLF 原本・ピン・Archive）と本番 AppData（設定・recovery）を配置する。 */
export function seedV019UserState({ appDataRoot, localAppDataRoot, identifier, workspaceRoot }) {
  const prodAppData = join(appDataRoot, identifier);
  const prodEbWebView = join(localAppDataRoot, identifier, 'EBWebView');
  rmSync(prodAppData, { recursive: true, force: true });
  rmSync(prodEbWebView, { recursive: true, force: true });

  mkdirSync(workspaceRoot, { recursive: true });
  const canonicalWorkspace =
    typeof realpathSync.native === 'function' ? realpathSync.native(workspaceRoot) : realpathSync(workspaceRoot);

  const notePath = join(canonicalWorkspace, ORIGINAL_NOTE_NAME);
  const pinnedPath = join(canonicalWorkspace, PINNED_NOTE_NAME);
  const archivedPath = join(canonicalWorkspace, ARCHIVED_NOTE_NAME);

  // UTF-8 BOM (EF BB BF) + CRLF 原本
  const originalNoteBytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(ORIGINAL_NOTE_BODY, 'utf8'),
  ]);
  const pinnedNoteBytes = Buffer.from('# ピン留め\r\n', 'utf8');
  const archivedNoteBytes = Buffer.from('# 保管ノート\r\n', 'utf8');

  writeFileSync(notePath, originalNoteBytes);
  writeFileSync(pinnedPath, pinnedNoteBytes);
  writeFileSync(archivedPath, archivedNoteBytes);

  const metadataDir = join(canonicalWorkspace, '.quiet');
  mkdirSync(metadataDir, { recursive: true });
  const metadataPath = join(metadataDir, 'workspace.json');
  const metadata = {
    version: 1,
    pinned: [PINNED_NOTE_NAME],
    archived: [ARCHIVED_NOTE_NAME],
    lastOpened: ORIGINAL_NOTE_NAME,
    expandedFolders: [],
  };
  writeFileSync(metadataPath, JSON.stringify(metadata, null, 2), 'utf8');

  mkdirSync(prodAppData, { recursive: true });
  const settingsPath = join(prodAppData, 'settings.json');
  // v0.1.9 (c574ee9) の AppSettings 形式。v0.2.0 以降で増えた 3 モードキーは含めない。
  const settings = {
    autosave: false,
    openLastNoteOnLaunch: true,
    defaultLocation: null,
    lastWorkspace: canonicalWorkspace,
    fontSize: 16,
    lineWrap: false,
    spellCheck: false,
    tabWidth: 4,
    syncScroll: false,
    halfWidthAscii: false,
    halfWidthSeparators: false,
    theme: 'dark',
    palette: 'iris',
    previewTypeface: 'sans',
    compactSidebar: true,
    showCreatedAt: true,
    sidebarCollapsed: false,
    viewMode: 'write',
    editMode: 'source',
    countMode: 'words',
    searchIncludeArchived: false,
    recentFiles: [],
    cursorPositions: [],
    workspaces: [
      {
        path: canonicalWorkspace,
        name: basename(canonicalWorkspace),
        openedAt: 1790000000000,
      },
    ],
  };
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');

  const recoveryDir = join(prodAppData, 'recovery');
  mkdirSync(recoveryDir, { recursive: true });
  const recoveryKey = blake3Hex(notePath);
  const recoveryFilePath = join(recoveryDir, `${recoveryKey}.json`);
  // v0.1.9 の RecoverySnapshot 形式（base フィールドなし）。
  const recoverySnapshot = {
    path: notePath,
    content: UNSAVED_DRAFT_CONTENT,
    savedAt: 1790000000123,
  };
  writeFileSync(recoveryFilePath, JSON.stringify(recoverySnapshot), 'utf8');

  return {
    prodAppData,
    prodEbWebView,
    workspace: canonicalWorkspace,
    notePath,
    pinnedPath,
    archivedPath,
    metadataPath,
    settingsPath,
    recoveryFilePath,
    expected: {
      noteSha256: sha256Buffer(originalNoteBytes),
      pinnedSha256: sha256Buffer(pinnedNoteBytes),
      archivedSha256: sha256Buffer(archivedNoteBytes),
      settings,
      metadata,
      recoverySnapshot,
    },
  };
}

/** 更新前後・起動後のディスク状態（原本 BOM+CRLF SHA-256、設定、メタデータ、未保存控え）を照合する。 */
export function verifyPreservedStateOnDisk(seeded, { strictSettingsEquality = true } = {}) {
  const noteBytes = readFileSync(seeded.notePath);
  const noteSha256 = sha256Buffer(noteBytes);
  if (noteSha256 !== seeded.expected.noteSha256) {
    throw new Error(
      `原本 ${ORIGINAL_NOTE_NAME} の SHA-256 が変化した（期待 ${seeded.expected.noteSha256}、実際 ${noteSha256}）`,
    );
  }
  if (noteBytes.length < 3 || noteBytes[0] !== 0xef || noteBytes[1] !== 0xbb || noteBytes[2] !== 0xbf) {
    throw new Error(`原本 ${ORIGINAL_NOTE_NAME} の UTF-8 BOM が失われた`);
  }
  const noteText = noteBytes.subarray(3).toString('utf8');
  if (!noteText.includes('\r\n') || /(^|[^\r])\n/.test(noteText)) {
    throw new Error(`原本 ${ORIGINAL_NOTE_NAME} の CRLF 改行コードが崩れた`);
  }

  for (const [label, filePath, expectedHash] of [
    [PINNED_NOTE_NAME, seeded.pinnedPath, seeded.expected.pinnedSha256],
    [ARCHIVED_NOTE_NAME, seeded.archivedPath, seeded.expected.archivedSha256],
  ]) {
    const actual = sha256File(filePath);
    if (actual !== expectedHash) {
      throw new Error(`${label} の SHA-256 が変化した（期待 ${expectedHash}、実際 ${actual}）`);
    }
  }

  if (!existsSync(seeded.metadataPath)) {
    throw new Error(`.quiet/workspace.json が失われた: ${seeded.metadataPath}`);
  }
  const actualMetadata = JSON.parse(readFileSync(seeded.metadataPath, 'utf8'));
  if (JSON.stringify(actualMetadata) !== JSON.stringify(seeded.expected.metadata)) {
    throw new Error(
      `.quiet/workspace.json が期待値と一致しない（期待 ${JSON.stringify(seeded.expected.metadata)}、実際 ${JSON.stringify(actualMetadata)}）`,
    );
  }

  if (!existsSync(seeded.recoveryFilePath)) {
    throw new Error(`未保存の控え（recovery）が失われた: ${seeded.recoveryFilePath}`);
  }
  const actualRecovery = JSON.parse(readFileSync(seeded.recoveryFilePath, 'utf8'));
  if (
    actualRecovery.path !== seeded.expected.recoverySnapshot.path ||
    actualRecovery.content !== seeded.expected.recoverySnapshot.content
  ) {
    throw new Error(
      `未保存の控え（recovery）の内容が変化した（実際 ${JSON.stringify(actualRecovery)}）`,
    );
  }

  if (!existsSync(seeded.settingsPath)) {
    throw new Error(`本番 settings.json が失われた: ${seeded.settingsPath}`);
  }
  const actualSettings = JSON.parse(readFileSync(seeded.settingsPath, 'utf8'));
  if (strictSettingsEquality) {
    if (JSON.stringify(actualSettings) !== JSON.stringify(seeded.expected.settings)) {
      throw new Error('NSIS 更新処理で settings.json の内容が予期せず変更された');
    }
  } else {
    const requiredKeys = [
      'autosave',
      'openLastNoteOnLaunch',
      'lastWorkspace',
      'theme',
      'palette',
      'fontSize',
      'tabWidth',
      'lineWrap',
      'editMode',
    ];
    for (const key of requiredKeys) {
      if (actualSettings[key] !== seeded.expected.settings[key]) {
        throw new Error(
          `起動後の settings.json で ${key} が引き継がれていない（期待 ${JSON.stringify(seeded.expected.settings[key])}、実際 ${JSON.stringify(actualSettings[key])}）`,
        );
      }
    }
  }

  return { noteSha256 };
}

/** インストール済み実行ファイルの実体と FileVersion / ProductVersion を照合する。 */
export function verifyInstalledExecutable({ installedExePath, expectedVersion, readVersionInfo }) {
  if (!existsSync(installedExePath)) {
    throw new Error(`インストール先の実行ファイルが見つからない: ${installedExePath}`);
  }
  const info = readVersionInfo(installedExePath);
  const productOk = versionMatchesExpected(info?.ProductVersion, expectedVersion);
  const fileOk = versionMatchesExpected(info?.FileVersion, expectedVersion);
  if (!productOk && !fileOk) {
    throw new Error(
      `インストール済み実行ファイルの版が一致しない（期待 ${expectedVersion}、ProductVersion=${info?.ProductVersion ?? '(なし)'}、FileVersion=${info?.FileVersion ?? '(なし)'}）`,
    );
  }
  return {
    installedExePath,
    sha256: sha256File(installedExePath),
    versionInfo: info,
  };
}

// --- Windows 実環境用の既定依存関数（隔離 CI VM でのみ呼ばれる） ---

function readWindowsVersionInfo(exePath) {
  const escaped = exePath.replace(/'/g, "''");
  const script =
    `$v = (Get-Item -LiteralPath '${escaped}').VersionInfo; ` +
    `[PSCustomObject]@{ ProductVersion = $v.ProductVersion; FileVersion = $v.FileVersion; ProductName = $v.ProductName } | ConvertTo-Json -Compress`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`VersionInfo の取得に失敗した（${exePath}）: ${result.error ?? result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout.trim());
}

function queryRunningExecutablePath(pid) {
  const script =
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | Select-Object ProcessId, ExecutablePath; ` +
    `if ($null -eq $p) { 'null' } else { $p | ConvertTo-Json -Compress }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error || result.status !== 0) return null;
  const raw = result.stdout.trim();
  if (!raw || raw === 'null') return null;
  return JSON.parse(raw).ExecutablePath ?? null;
}

function terminateInstalledQuietProcesses(installedExePath) {
  const norm = normalizePathKey(installedExePath);
  const script =
    `$p = @(Get-CimInstance Win32_Process -Filter "Name='${EXPECTED_MAIN_BINARY}'" | Select-Object ProcessId, ExecutablePath); ` +
    `if ($p.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $p -Compress }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error || result.status !== 0 || !result.stdout.trim()) return;
  const parsed = JSON.parse(result.stdout.trim());
  const list = Array.isArray(parsed) ? parsed : [parsed];
  for (const entry of list) {
    if (entry.ExecutablePath && normalizePathKey(entry.ExecutablePath) === norm) {
      spawnSync('taskkill', ['/pid', String(entry.ProcessId), '/T', '/F'], { stdio: 'ignore' });
    }
  }
}

function downloadBaselineFromGitHub({ repo, tag, asset, destDir }) {
  mkdirSync(destDir, { recursive: true });
  const args = ['release', 'download', tag, '-p', asset, '--dir', destDir];
  if (repo) args.push('-R', repo);
  const result = spawnSync('gh', args, { encoding: 'utf8', timeout: 120_000 });
  if (result.error || result.status !== 0) {
    const detail = result.error ? String(result.error) : (result.stderr || result.stdout).trim();
    throw new Error(`gh release download ${tag} (${asset}) に失敗した: ${detail}`);
  }
  const downloaded = join(destDir, asset);
  if (!existsSync(downloaded)) {
    throw new Error(`ダウンロード後に ${asset} が見つからない: ${downloaded}`);
  }
  return downloaded;
}

function runNsisSilentInstaller(installerPath) {
  const result = spawnSync(installerPath, ['/S'], {
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error ? String(result.error) : `exit=${result.status} ${result.stderr.trim()}`;
    throw new Error(`NSIS サイレントインストール（/S）に失敗した（${installerPath}）: ${detail}`);
  }
}

async function pollUntil(predicate, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function waitForFileAndVersion({ installedExePath, expectedVersion, readVersionInfo, timeoutMs = 20_000 }) {
  let lastError = null;
  const ok = await pollUntil(() => {
    try {
      verifyInstalledExecutable({ installedExePath, expectedVersion, readVersionInfo });
      return true;
    } catch (error) {
      lastError = error;
      return false;
    }
  }, timeoutMs, 250);
  if (!ok) throw lastError ?? new Error(`インストール結果を確認できなかった: ${installedExePath}`);
  return verifyInstalledExecutable({ installedExePath, expectedVersion, readVersionInfo });
}

async function fetchCdpTargets(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function isCdpAlive(port) {
  try {
    return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok;
  } catch {
    return false;
  }
}

/** インストール済みの本番 Quiet を起動し、設定・ピン・Archive・復元バナー・選択前原本不変を検証して必ず終了する。 */
async function launchAndVerifyInstalledApp({ installedExePath, seeded, cdpPort = DEFAULT_CDP_PORT }) {
  const { chromium, expect } = await import('@playwright/test');
  const additionalArgs = [
    `--remote-debugging-port=${cdpPort}`,
    '--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
  ].join(' ');

  let exited = null;
  const child = spawn(installedExePath, [], {
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: additionalArgs,
    },
  });
  child.on('exit', (code, signal) => {
    exited = `code=${code} signal=${signal}`;
  });

  let browser = null;
  try {
    const ready = await pollUntil(async () => {
      if (exited !== null) return true;
      const targets = await fetchCdpTargets(cdpPort);
      return Array.isArray(targets) && targets.some((t) => t.type === 'page' && APP_URL_RE.test(t.url));
    }, 60_000, 200);

    if (exited !== null) {
      throw new Error(`更新後の本番 Quiet が起動直後に終了した（${exited}）`);
    }
    if (!ready) {
      throw new Error(`更新後の本番 Quiet の WebView2 ページが 60 秒以内に現れない（port ${cdpPort}）`);
    }

    const actualRunningExe = child.pid ? queryRunningExecutablePath(child.pid) : null;
    if (actualRunningExe && normalizePathKey(actualRunningExe) !== normalizePathKey(installedExePath)) {
      throw new Error(
        `起動プロセスの実行パスが想定と違う（想定 ${installedExePath}、実際 ${actualRunningExe}）`,
      );
    }

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    let page = null;
    const foundPage = await pollUntil(() => {
      const pages = browser
        .contexts()
        .flatMap((c) => c.pages())
        .filter((p) => APP_URL_RE.test(p.url()));
      page = pages[0] ?? null;
      return page !== null;
    }, 20_000, 150);

    if (!foundPage || !page) {
      throw new Error('更新後の本番 Quiet の本体ページへ接続できなかった');
    }

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark', { timeout: 20_000 });
    await expect(page.locator('html')).toHaveAttribute('data-palette', 'iris', { timeout: 20_000 });
    await expect(page.getByRole('navigation', { name: '現在位置' })).toContainText(ORIGINAL_NOTE_NAME, {
      timeout: 20_000,
    });
    await expect(page.getByRole('alert')).toContainText('前回保存されなかった変更を復元しました', {
      timeout: 20_000,
    });
    await expect(page.getByRole('textbox', { name: 'Markdown エディタ' })).toContainText(UNSAVED_DRAFT_MARKER, {
      timeout: 20_000,
    });

    const notesSection = page.getByRole('navigation', { name: 'ファイル' }).locator('.tree-section').filter({
      has: page.getByRole('heading', { name: 'ノート', exact: true }),
    });
    const pinnedRow = notesSection.locator('.tree-row--file').filter({
      has: page.locator('.tree-label').getByText(PINNED_NOTE_NAME, { exact: true }),
    });
    await expect(pinnedRow.locator('.tree-pin')).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: 'アーカイブ', exact: true }).click();
    const archiveSection = page.locator('.sidebar-dock').filter({
      has: page.getByRole('button', { name: 'アーカイブ', exact: true }),
    });
    const archivedRow = archiveSection.locator('.tree-row--file').filter({
      has: page.locator('.tree-label').getByText(ARCHIVED_NOTE_NAME, { exact: true }),
    });
    await expect(archivedRow).toBeVisible({ timeout: 20_000 });

    // 復元バナーで操作を選ぶ前に、原本（BOM + CRLF）・メタデータ・設定・控えが不変であることを確認する。
    verifyPreservedStateOnDisk(seeded, { strictSettingsEquality: false });

    return {
      runningExecutablePath: actualRunningExe ?? installedExePath,
      uiVerified: true,
    };
  } finally {
    await browser?.close().catch(() => {});
    if (child.pid && exited === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    terminateInstalledQuietProcesses(installedExePath);
    await pollUntil(async () => !(await isCdpAlive(cdpPort)), 15_000, 150);
  }
}

/**
 * NSIS 更新検証の全体オーケストレータ。単体テストから依存を差し替えて全分岐を検証できる。
 */
export async function runNsisUpgradeVerification(options, overrides = {}) {
  const deps = {
    platform: process.platform,
    env: process.env,
    downloadBaseline: downloadBaselineFromGitHub,
    runInstaller: runNsisSilentInstaller,
    readVersionInfo: readWindowsVersionInfo,
    terminateExisting: terminateInstalledQuietProcesses,
    launchAndVerifyApp: launchAndVerifyInstalledApp,
    waitForInstalled: waitForFileAndVersion,
    log: (msg) => console.log(msg),
    ...overrides,
  };

  assertSafeExecutionEnvironment({ platform: deps.platform, env: deps.env });

  const repoRoot = resolve(options.repoRoot ?? '.');
  const expectedVersion = options.expectedVersion ?? deps.env.EXPECTED_VERSION;
  const installerPath = options.installerPath ?? deps.env.INSTALLER_PATH;
  const expectedSha256 = options.expectedSha256 ?? deps.env.INSTALLER_SHA256;
  const repo = options.repo ?? deps.env.GITHUB_REPOSITORY ?? '';
  const appDataRoot = options.appDataRoot ?? deps.env.APPDATA;
  const localAppDataRoot = options.localAppDataRoot ?? deps.env.LOCALAPPDATA;
  const baselineFallback = options.baselineFallback ?? deps.env.QUIET_NSIS_BASELINE_FALLBACK ?? 'require';

  if (!appDataRoot || !localAppDataRoot) {
    throw new Error('APPDATA と LOCALAPPDATA が設定されていない');
  }

  const config = loadProductionTauriConfig(repoRoot, expectedVersion);
  const candidate = verifyCandidateInstaller({
    installerPath,
    expectedSha256,
    expectedVersion,
    productName: config.productName,
  });

  const installedDir = join(localAppDataRoot, config.productName);
  const installedExePath = join(installedDir, EXPECTED_MAIN_BINARY);

  const workDir = mkdtempSync(join(tmpdir(), 'quiet-nsis-upgrade-'));
  const downloadDir = join(workDir, 'baseline');
  const workspaceRoot = join(workDir, 'workspace');

  let baselineInstalled = false;
  let baselineExeSha256 = null;
  try {
    deps.terminateExisting(installedExePath);

    // 1. 旧版（v0.1.9）を GitHub Releases から取得して SHA-256 照合のうえサイレントインストールする。
    let baselineInstallerPath = null;
    try {
      baselineInstallerPath = deps.downloadBaseline({
        repo,
        tag: BASELINE_TAG,
        asset: BASELINE_ASSET,
        destDir: downloadDir,
      });
    } catch (error) {
      if (baselineFallback !== 'seed-only') {
        throw new Error(
          `旧版 ${BASELINE_TAG}（${BASELINE_ASSET}）の取得に失敗したため更新検証を中断した（QUIET_NSIS_BASELINE_FALLBACK=seed-only 未指定時は fail-closed）: ${error.message}`,
          { cause: error },
        );
      }
      deps.log(
        `[warn] 旧版 ${BASELINE_TAG} を取得できなかったため seed-only フォールバックで続行する: ${error.message}`,
      );
    }

    if (baselineInstallerPath) {
      const actualBaselineSha = sha256File(baselineInstallerPath);
      if (actualBaselineSha !== BASELINE_SHA256) {
        throw new Error(
          `旧版 ${BASELINE_ASSET} の SHA-256 が固定値と一致しない（期待 ${BASELINE_SHA256}、実際 ${actualBaselineSha}）`,
        );
      }
      deps.runInstaller(baselineInstallerPath);
      const baselineInstalledInfo = await deps.waitForInstalled({
        installedExePath,
        expectedVersion: BASELINE_VERSION,
        readVersionInfo: deps.readVersionInfo,
      });
      baselineInstalled = true;
      baselineExeSha256 = baselineInstalledInfo.sha256;
      deps.log(`旧版 ${BASELINE_VERSION} をインストール確認済み: ${installedExePath}`);
    }

    // 2. 本番識別子（com.quiet-md.app）の AppData と Workspace に v0.1.9 互換データを配置する。
    const seeded = seedV019UserState({
      appDataRoot,
      localAppDataRoot,
      identifier: config.identifier,
      workspaceRoot,
    });

    // 3. 候補 NSIS インストーラで同一ユーザーの上書き更新（/S）を実行する。
    deps.terminateExisting(installedExePath);
    deps.runInstaller(candidate.absInstaller);
    const upgradedInfo = await deps.waitForInstalled({
      installedExePath,
      expectedVersion,
      readVersionInfo: deps.readVersionInfo,
    });
    if (baselineExeSha256 && upgradedInfo.sha256 === baselineExeSha256) {
      throw new Error('上書き更新後もインストール済み実行ファイルのバイト列が旧版のまま変化していない');
    }

    // 4. 更新直後（起動前）のディスク上の設定・メタデータ・未保存控え・原本 SHA-256 を照合する。
    verifyPreservedStateOnDisk(seeded, { strictSettingsEquality: true });

    // 5. インストール済み本番アプリを起動し、設定・ピン・Archive・復元候補・選択前原本不変を確認して確実に終了する。
    const launchResult = await deps.launchAndVerifyApp({
      installedExePath,
      seeded,
      cdpPort: options.cdpPort ?? DEFAULT_CDP_PORT,
    });

    // 6. 起動・終了後も候補インストーラが 1 本のままで、検証した SHA-256 と 1 ビットも違わないことを再確認する。
    const postCandidate = verifyCandidateInstaller({
      installerPath,
      expectedSha256,
      expectedVersion,
      productName: config.productName,
    });

    const summary = {
      candidateFile: postCandidate.fileName,
      candidateSha256: postCandidate.sha256,
      expectedVersion,
      identifier: config.identifier,
      installedExePath,
      installedVersion: upgradedInfo.versionInfo.ProductVersion ?? upgradedInfo.versionInfo.FileVersion,
      baselineInstalled,
      originalNoteSha256: seeded.expected.noteSha256,
      launchResult,
    };

    if (deps.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        deps.env.GITHUB_STEP_SUMMARY,
        [
          '### NSIS 更新・データ保全検証',
          '',
          `- 候補インストーラ: \`${summary.candidateFile}\` (\`${summary.candidateSha256}\`)`,
          `- 旧版 ${BASELINE_VERSION} インストール: ${baselineInstalled ? '実施（SHA-256 照合済み）' : 'seed-only フォールバック'}`,
          `- 本番識別子: \`${summary.identifier}\``,
          `- 更新後実行ファイル: \`${summary.installedExePath}\`（版: \`${summary.installedVersion}\`）`,
          `- 原本 \`${ORIGINAL_NOTE_NAME}\`（UTF-8 BOM + CRLF）SHA-256 不変: \`${summary.originalNoteSha256}\``,
          `- 実アプリ起動・UI 確認（テーマ・ピン・Archive・復元候補）: 通過`,
          '',
        ].join('\n'),
      );
    }

    deps.log(
      `NSIS 更新検証に通過: ${summary.candidateFile} (${summary.candidateSha256}) -> ${summary.installedExePath} (${summary.installedVersion})`,
    );
    return summary;
  } finally {
    deps.terminateExisting(installedExePath);
    rmSync(workDir, { recursive: true, force: true });
  }
}

// CLI エントリポイント（直接実行されたときだけ動く。import 時は副作用なし）。
const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  runNsisUpgradeVerification({})
    .catch((error) => {
      console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    });
}
