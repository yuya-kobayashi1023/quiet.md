import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { test as fixtures } from '../e2e-native/fixtures';
import { appPage, cleanupAfterStartupFailure, gracefulClose } from '../e2e-native/runtime';

// 実際の _session を呼び、Playwright の use が再起動の完了を待たずに戻る順序を作る。
// アプリ・ファイル・CDP には触れない。
vi.mock('node:fs', () => ({ existsSync: () => true }));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('../e2e-native/runtime', () => ({
  EXE: 'fake', CDP_PORT: 0, tempDir: vi.fn(), waitForPortClosed: vi.fn(),
  connect: vi.fn(async () => ({})), appPage: vi.fn(), gracefulClose: vi.fn(),
  cleanupAfterStartupFailure: vi.fn(),
}));
vi.mock('../e2e/fixtures', () => ({
  test: { extend: (definitions) => definitions },
  QuietApp: class { constructor(page) { this.page = page; Object.assign(this, page); } },
  expect: Object.assign((locator) => locator, {
    poll: (read) => ({ toBe: (expected) => expect(read()).toBe(expected) }),
  }),
}));

beforeEach(() => vi.stubEnv('APPDATA', undefined));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it('再起動で設定復元を待ち、起動中の中断でも新しいプロセスを終了する', async () => {
  const first = Object.assign(new EventEmitter(), { pid: 1 });
  const next = Object.assign(new EventEmitter(), { pid: 2 });
  spawn.mockReturnValueOnce(first).mockReturnValueOnce(next);
  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const makePage = (restore) => {
    let restored = false;
    return {
      screenshot: vi.fn(async () => Buffer.alloc(0)),
      locator: () => ({ click: () => first.emit('exit', 0, null) }),
      getByRole: () => ({
        or: () => ({ toBeVisible() {} }),
        isVisible: () => { expect(restored).toBe(true); return false; },
      }),
      breadcrumb: { toContainText: async () => { await restore(); restored = true; } },
      notesSection: { toBeVisible() {} },
    };
  };
  const nextPage = makePage(() => { entered.resolve(); return pending.promise; });
  appPage.mockResolvedValueOnce(makePage(async () => {})).mockResolvedValueOnce(nextPage);
  let restartResult;
  await fixtures._session({ workspace: 'test', extraWorkspacePaths: {} }, async ({ restart }) => {
    restartResult = restart('close');
    await Promise.race([entered.promise, restartResult]);
  }, { status: 'timedOut', expectedStatus: 'passed', attach: vi.fn() });
  pending.reject(new Error('page closed'));
  await expect(restartResult).rejects.toThrow('page closed');
  expect(gracefulClose).toHaveBeenCalledOnce();
  expect(gracefulClose.mock.calls[0][0].child.pid).toBe(next.pid);
  expect(nextPage.screenshot).toHaveBeenCalledOnce();
  expect(cleanupAfterStartupFailure).not.toHaveBeenCalled();
});

it('起動失敗の掃除に失敗しても元の例外を保ち、終了処理を重ねない', async () => {
  spawn.mockReturnValueOnce(new EventEmitter());
  appPage.mockRejectedValueOnce(new Error('no page'));
  cleanupAfterStartupFailure.mockRejectedValueOnce(new Error('cleanup error'));
  await expect(fixtures._session({ workspace: 'test', extraWorkspacePaths: {} }, vi.fn(), { attach: vi.fn() }))
    .rejects.toThrow(/no page\n\[cleanup failed\] cleanup error/);
  expect(cleanupAfterStartupFailure).toHaveBeenCalledOnce();
  expect(gracefulClose).not.toHaveBeenCalled();
});
