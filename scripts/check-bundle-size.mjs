#!/usr/bin/env node
// ビルド成果物（dist/）のバンドルサイズが上限を超えていないか検証する。
//
//   npm run build && npm run check:bundle
//   node scripts/check-bundle-size.mjs [--dist <path>]
//
// dist/index.html から参照される初期ロード対象（entry JS / modulepreload / CSS）と、
// dist/assets/ 内の最大単一 JS チャンクを計測し、上限超過時は原因チャンクを出力して
// 非ゼロで終了する。
//
// Entry JS は「起動時に読むアプリ自身のコード」。entry script に加え、modulepreload のうち
// vendor のチャンク（vite.config.ts の codeSplitting.groups と rolldown-runtime）以外も数える。
// Rolldown は、起動時と遅延チャンクの両方が使うモジュール（errors.ts など）を entry から
// 別チャンクへ出すことがあり、entry script だけを測ると起動時のコードが減っていなくても数字だけが下がる。

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// パフォーマンス予算（raw バイト基準。v0.1.9 計測値 + 約 11〜16% のマージン）。
// gzip は圧縮実装（OS / Node / Rolldown）で微差が出るため、判定は決定的な raw バイトで行い、
// gzip サイズは参考値として出力に併記する。
export const BUDGETS = {
  entryJsBytes: 110_000, // v0.1.9 計測 96.55 kB (+13.9%)。#95 で遅延読み込みを進めた後の実測は 98.7 kB 前後（上限の 90% 以下）
  initialJsBytes: 920_000, // 計測 829.40 kB (+10.9%)
  initialCssBytes: 32_000, // 計測 27.86 kB (+14.8%)
  maxJsChunkBytes: 385_000, // 計測 338.82 kB (+13.6%)
};

/**
 * vendor として Entry JS に数えない modulepreload のチャンク名。
 * vite.config.ts の codeSplitting.groups の name をそのまま読む（手で並べるとずれる）。
 */
export function vendorChunkNames(viteConfigText) {
  const names = [...viteConfigText.matchAll(/\bname:\s*"([^"]+)"/g)].map((m) => m[1]);
  return ["rolldown-runtime", ...names];
}

const VENDOR_CHUNK_NAMES = vendorChunkNames(readFileSync(join(root, "vite.config.ts"), "utf8"));

/** 出力名は `[name]-[hash].js`。hash は英数字・_・- の 8 文字。 */
function isVendorChunk(file) {
  const name = file.split("/").pop() ?? file;
  return VENDOR_CHUNK_NAMES.some((chunk) => new RegExp(`^${chunk}-[\\w-]{8}\\.js$`).test(name));
}

function parseArgs(argv) {
  let distDir = join(root, "dist");
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dist" && argv[i + 1]) {
      distDir = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { distDir };
}

function parseAttributes(tagAttrs) {
  const attrs = {};
  const attrPattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of tagAttrs.matchAll(attrPattern)) {
    const key = match[1].toLowerCase();
    attrs[key] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return attrs;
}

function isLocalAsset(url) {
  return Boolean(url) && !/^(?:[a-z]+:)?\/\//i.test(url) && !url.startsWith("data:");
}

function parseIndexHtml(html) {
  const entryJs = [];
  const preloadJs = [];
  const initialCss = [];

  for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = parseAttributes(match[1]);
    if (attrs.type === "module" && isLocalAsset(attrs.src)) {
      entryJs.push(attrs.src);
    }
  }

  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseAttributes(match[1]);
    const relTokens = (attrs.rel ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!isLocalAsset(attrs.href)) continue;
    if (relTokens.includes("modulepreload") && attrs.href.endsWith(".js")) {
      preloadJs.push(attrs.href);
    } else if (relTokens.includes("stylesheet") && attrs.href.endsWith(".css")) {
      initialCss.push(attrs.href);
    }
  }

  return {
    entryJs: [...new Set(entryJs)],
    preloadJs: [...new Set(preloadJs)],
    initialCss: [...new Set(initialCss)],
  };
}

function measureFile(distDir, assetUrl) {
  const cleanRel = assetUrl.replace(/^\/+/, "");
  const absPath = resolve(distDir, cleanRel);
  const relFromDist = relative(distDir, absPath);
  if (relFromDist.startsWith("..") || !existsSync(absPath)) {
    throw new Error(`参照されているファイルが見つかりません: ${assetUrl} (${absPath})`);
  }
  const buf = readFileSync(absPath);
  return {
    file: cleanRel.replace(/\\/g, "/"),
    rawBytes: buf.length,
    gzipBytes: gzipSync(buf, { level: 9 }).length,
  };
}

function formatKb(bytes) {
  return `${(bytes / 1000).toFixed(2)} kB`;
}

function sumBytes(items, key) {
  return items.reduce((total, item) => total + item[key], 0);
}

function main() {
  const { distDir } = parseArgs(process.argv.slice(2));
  const indexPath = join(distDir, "index.html");
  const assetsDir = join(distDir, "assets");

  if (!existsSync(indexPath) || !existsSync(assetsDir)) {
    console.error(`error: ${distDir} にビルド成果物が見つかりません。先に npm run build を実行してください。`);
    process.exit(1);
  }

  const html = readFileSync(indexPath, "utf8");
  const refs = parseIndexHtml(html);
  if (refs.entryJs.length === 0) {
    console.error("error: dist/index.html から entry module script を検出できませんでした。");
    process.exit(1);
  }
  if (refs.initialCss.length === 0) {
    console.error("error: dist/index.html から初期 stylesheet を検出できませんでした。");
    process.exit(1);
  }

  const entryJsStats = refs.entryJs.map((url) => measureFile(distDir, url));
  const preloadJsStats = refs.preloadJs
    .filter((url) => !refs.entryJs.includes(url))
    .map((url) => measureFile(distDir, url));
  const initialJsStats = [...entryJsStats, ...preloadJsStats];
  const appJsStats = [...entryJsStats, ...preloadJsStats.filter((item) => !isVendorChunk(item.file))];
  const initialCssStats = refs.initialCss.map((url) => measureFile(distDir, url));

  const allJsChunks = readdirSync(assetsDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => measureFile(distDir, `assets/${name}`))
    .sort((a, b) => b.rawBytes - a.rawBytes);

  if (allJsChunks.length === 0) {
    console.error("error: dist/assets/ に JS チャンクが見つかりません。");
    process.exit(1);
  }

  const maxJsChunk = allJsChunks[0];

  const checks = [
    {
      label: "Entry JS",
      actualRaw: sumBytes(appJsStats, "rawBytes"),
      actualGzip: sumBytes(appJsStats, "gzipBytes"),
      limitRaw: BUDGETS.entryJsBytes,
      culprits: [...appJsStats].sort((a, b) => b.rawBytes - a.rawBytes),
    },
    {
      label: "Initial JS (total)",
      actualRaw: sumBytes(initialJsStats, "rawBytes"),
      actualGzip: sumBytes(initialJsStats, "gzipBytes"),
      limitRaw: BUDGETS.initialJsBytes,
      culprits: [...initialJsStats].sort((a, b) => b.rawBytes - a.rawBytes),
    },
    {
      label: "Initial CSS",
      actualRaw: sumBytes(initialCssStats, "rawBytes"),
      actualGzip: sumBytes(initialCssStats, "gzipBytes"),
      limitRaw: BUDGETS.initialCssBytes,
      culprits: [...initialCssStats].sort((a, b) => b.rawBytes - a.rawBytes),
    },
    {
      label: "Max JS chunk",
      actualRaw: maxJsChunk.rawBytes,
      actualGzip: maxJsChunk.gzipBytes,
      limitRaw: BUDGETS.maxJsChunkBytes,
      culprits: allJsChunks.filter((c) => c.rawBytes > BUDGETS.maxJsChunkBytes),
    },
  ];

  console.log(`Bundle size check (${relative(root, distDir) || "."}/):`);
  console.log(
    `  ${"Metric".padEnd(20)} ${"Actual (raw)".padStart(13)} ${"Gzip".padStart(12)} ${"Limit (raw)".padStart(13)} ${"Usage".padStart(8)}  Status`,
  );
  console.log(`  ${"-".repeat(76)}`);

  const failures = [];
  for (const check of checks) {
    const passed = check.actualRaw <= check.limitRaw;
    const usage = `${((check.actualRaw / check.limitRaw) * 100).toFixed(1)}%`;
    const status = passed ? "PASS" : "FAIL";
    console.log(
      `  ${check.label.padEnd(20)} ${formatKb(check.actualRaw).padStart(13)} ${formatKb(check.actualGzip).padStart(12)} ${formatKb(check.limitRaw).padStart(13)} ${usage.padStart(8)}  ${status}`,
    );
    if (!passed) failures.push(check);
  }

  console.log("\nInitial JS chunks (entry + modulepreload。Entry JS は entry と app の合計):");
  for (const item of initialJsStats) {
    const role = entryJsStats.includes(item) ? "entry" : isVendorChunk(item.file) ? "vendor" : "app";
    console.log(
      `  [${role.padEnd(7)}] ${item.file.padEnd(44)} ${formatKb(item.rawBytes).padStart(10)}  (gzip: ${formatKb(item.gzipBytes)})`,
    );
  }

  console.log("\nInitial CSS:");
  for (const item of initialCssStats) {
    console.log(
      `  ${item.file.padEnd(54)} ${formatKb(item.rawBytes).padStart(10)}  (gzip: ${formatKb(item.gzipBytes)})`,
    );
  }

  console.log("\nTop 5 largest JS chunks:");
  for (const item of allJsChunks.slice(0, 5)) {
    console.log(
      `  ${item.file.padEnd(54)} ${formatKb(item.rawBytes).padStart(10)}  (gzip: ${formatKb(item.gzipBytes)})`,
    );
  }

  if (failures.length > 0) {
    console.error("\nBundle size budget exceeded:");
    for (const fail of failures) {
      const over = fail.actualRaw - fail.limitRaw;
      console.error(
        `  - ${fail.label}: ${formatKb(fail.actualRaw)} > ${formatKb(fail.limitRaw)} (+${formatKb(over)})`,
      );
      for (const culprit of fail.culprits.slice(0, 5)) {
        console.error(`      * ${culprit.file}: ${formatKb(culprit.rawBytes)} (gzip: ${formatKb(culprit.gzipBytes)})`);
      }
    }
    process.exit(1);
  }
}

main();
