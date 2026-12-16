#!/usr/bin/env node
// 進み具合を 1 画面で見る（AGENTS.md §11）。`npm run status`。
// gh と git を呼んで表示するだけで、何も書き換えない。ネットワークと gh の認証が要るので CI では実行しない。
//   - 開いている PR: draft か、検査結果、最終更新からの経過、引き継ぎメモの記入数、PR 上のレビュー・コメント数
//   - PR の無いリモートブランチ（ORG-003）

import { execFileSync } from 'node:child_process';

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const gh = (args) => JSON.parse(run('gh', args));

const ago = (iso) => {
  const h = (Date.now() - new Date(iso).getTime()) / 3_600_000;
  return h < 1 ? `${Math.round(h * 60)}分前` : h < 48 ? `${Math.round(h)}時間前` : `${Math.round(h / 24)}日前`;
};

const checks = (rollup = []) => {
  const n = { ok: 0, ng: 0, wait: 0 };
  for (const c of rollup) {
    const r = (c.conclusion || c.state || c.status || '').toUpperCase();
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(r)) n.ok++;
    else if (['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(r)) n.ng++;
    else n.wait++;
  }
  if (!rollup.length) return '検査なし';
  return [n.ng && `✗${n.ng}`, n.wait && `…${n.wait}`, n.ok && `✓${n.ok}`].filter(Boolean).join(' ');
};

// PR テンプレートの「引き継ぎメモ」の 4 項目のうち、記入済みの数（check-drift が欄の存在を保証する）
const HANDOFF_KEYS = ['済んだこと', '次の一手', '詰まっていること', '未コミットの変更'];
const handoff = (body = '') => {
  const sec = body.replace(/<!--[\s\S]*?-->/g, '').split(/^## 引き継ぎメモ\s*$/m)[1]?.split(/^## /m)[0];
  if (sec === undefined) return '欄なし';
  const filled = HANDOFF_KEYS.filter((k) => new RegExp(`^- ${k}:[ \\t]*\\S`, 'm').test(sec)).length;
  return `${filled}/${HANDOFF_KEYS.length}`;
};

const table = (rows) => {
  const width = (s) => [...String(s)].reduce((w, ch) => w + (/[ᄀ-￿]/.test(ch) ? 2 : 1), 0);
  const cols = rows[0].map((_, i) => Math.max(...rows.map((r) => width(r[i]))));
  for (const r of rows) console.log(r.map((c, i) => String(c) + ' '.repeat(cols[i] - width(c))).join('  ').trimEnd());
};

try {
  const open = gh(['pr', 'list', '--state', 'open', '--limit', '100', '--json',
    'number,title,isDraft,headRefName,updatedAt,statusCheckRollup,body,reviews,comments,mergeStateStatus']);
  console.log(`開いている PR: ${open.length} 件（draft ${open.filter((p) => p.isDraft).length}）\n`);
  if (open.length) {
    table([
      ['PR', '状態', '検査', 'マージ', '最終更新', '引継ぎ', 'レビュー', 'ブランチ / タイトル'],
      ...open.map((p) => [
        `#${p.number}`, p.isDraft ? 'draft' : 'ready', checks(p.statusCheckRollup), p.mergeStateStatus ?? '-',
        ago(p.updatedAt), handoff(p.body), (p.reviews?.length ?? 0) + (p.comments?.length ?? 0),
        `${p.headRefName}  ${p.title}`,
      ]),
    ]);
  }

  const all = gh(['pr', 'list', '--state', 'all', '--limit', '300', '--json', 'number,headRefName,state']);
  const openHeads = new Set(open.map((p) => p.headRefName));
  const lastPr = new Map();
  for (const p of all) if (!lastPr.has(p.headRefName)) lastPr.set(p.headRefName, p);
  const base = gh(['repo', 'view', '--json', 'defaultBranchRef']).defaultBranchRef?.name ?? 'master';
  const orphans = run('git', ['ls-remote', '--heads', 'origin'])
    .split('\n').filter(Boolean)
    .map((l) => { const [sha, ref] = l.split('\t'); return { sha, name: ref.replace('refs/heads/', '') }; })
    .filter((b) => b.name !== base && !openHeads.has(b.name));
  console.log(`\nPR の無いリモートブランチ（open な PR が無いもの）: ${orphans.length} 件`);
  if (orphans.length) {
    const when = (sha) => { try { return run('git', ['log', '-1', '--format=%cr', sha]).trim(); } catch { return '（未取得）'; } };
    table([
      ['ブランチ', '最終コミット', '過去の PR'],
      ...orphans.map((b) => {
        const p = lastPr.get(b.name);
        return [b.name, when(b.sha), p ? `#${p.number} ${p.state}` : 'なし'];
      }),
    ]);
  }
  console.log('\n引継ぎ = PR 本文の「引き継ぎメモ」4 項目のうち記入済みの数。レビュー = PR 上のレビューとコメントの数（AGENTS.md §11）。');
} catch (e) {
  console.error(`status: gh / git の呼び出しに失敗した（gh auth status を確認）: ${e.stderr || e.message}`);
  process.exit(1);
}
