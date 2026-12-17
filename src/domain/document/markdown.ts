/**
 * Markdown → Preview HTML と TOC。
 *
 * .specs/product/requirements.md §3.3 / U-023 / U-020。
 *
 * - CommonMark + GFM（table / task list / strikethrough）
 * - 本文の `#` は H1 のまま。降格しない（U-020）
 * - raw HTML は sanitize（U-023）
 * - Fenced code block は言語が明示されているときだけ highlight する（ADR-009）
 * - 外部リンクは WebView 内で遷移させない。クリックは UI 側で捌けるよう印を付ける
 * - 相対画像は asset URL へ変換する
 * - 画面専用の印（`data-source-line`、コードのコピーボタン）は option で付け、既定では出さない
 *
 * 長文編集の最適化:
 * - unified パイプラインをモジュール単位で凍結・再利用する（毎回 lowlight を再初期化しない）
 * - セクション / ブロック単位の有界 LRU キャッシュを持ち、未編集セクションの再パース・再 highlight を避ける
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeHighlight from "rehype-highlight";
import rehypeStringify from "rehype-stringify";
import { SKIP, visit } from "unist-util-visit";
import type { Root as MdastRoot } from "mdast";
import type { Root as HastRoot, Element } from "hast";
import { splitMarkdownSections } from "./markdown-sections";
import { collectHeadings, slugger, type Heading, type Slugger } from "./headings";
import { joinPath, PROTOCOL } from "./note-path";

export { extractHeadings, HEADING_ID_PREFIX, type Heading } from "./headings";
export { relativeNoteTarget } from "./note-path";

export interface RenderOptions {
  /** 相対パスの解決に使うディレクトリ。指定がなければ画像を変換しない。 */
  baseDir?: string;
  /** 相対パスを表示可能な URL へ変換する。Tauri では convertFileSrc。 */
  resolveAsset?: (absolutePath: string) => string;
  /**
   * トップレベルの要素へ `data-source-line` を振る（ADR-012）。
   *
   * Split の scroll 同期がこれを行の対応表として使う。
   * 画面表示のためだけの印なので、書き出し HTML では付けない。既定は false。
   */
  sourceLines?: boolean;
  /**
   * コードブロックへコピーボタンを付ける。
   *
   * 画面で押すためだけの部品なので、紙面（PDF）と書き出し HTML では付けない。既定は false。
   */
  copyButtons?: boolean;
}

export interface RenderResult {
  html: string;
  headings: Heading[];
}

export interface RenderedSection {
  /** 文書本文先頭からの 1 始まり開始行番号。 */
  startLine: number;
  /** セクション内の相対行番号で描画された sanitize 済み HTML。 */
  html: string;
}

const EXTERNAL = /^(https?:)?\/\//i;

/**
 * CJK と見なす範囲。
 *
 * 日本語の本文で改行を挟みうる文字はこの中に収まる。範囲は順に:
 *
 * - U+2E80–U+303F  CJK 部首補助・康熙部首・記号と句読点（「」。、 など）
 * - U+3040–U+30FF  ひらがな・カタカナ
 * - U+3400–U+4DBF  漢字 拡張 A
 * - U+4E00–U+9FFF  漢字
 * - U+F900–U+FAFF  互換漢字
 * - U+FF00–U+FFEF  半角・全角形（＃ ｜ など）
 */
const CJK =
  /[⺀-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/;

/** 文字を拾うためだけの、mdast の構造の当たり。 */
interface TextLike {
  type: string;
  value?: string;
  children?: TextLike[];
}

/** その節点が描画する最後の 1 文字。持たなければ undefined。 */
function lastCharOf(node: TextLike | undefined): string | undefined {
  if (!node || node.type === "break") return undefined;
  if (typeof node.value === "string") return node.value.slice(-1) || undefined;
  const children = node.children;
  if (!children) return undefined;
  for (let i = children.length - 1; i >= 0; i--) {
    const char = lastCharOf(children[i]);
    if (char) return char;
  }
  return undefined;
}

/** その節点が描画する最初の 1 文字。持たなければ undefined。 */
function firstCharOf(node: TextLike | undefined): string | undefined {
  if (!node || node.type === "break") return undefined;
  if (typeof node.value === "string") return node.value.slice(0, 1) || undefined;
  const children = node.children;
  if (!children) return undefined;
  for (const child of children) {
    const char = firstCharOf(child);
    if (char) return char;
  }
  return undefined;
}

/**
 * CJK 同士に挟まれた soft break を、空白を残さずに詰める（ADR-017）。
 *
 * Markdown では段落内の改行は空白 1 つとして描画される。英文ではそれが語の区切りとして
 * 正しいが、日本語では語の間に不要な空きが入る。「1 文 1 行」で書くと表示が崩れるので、
 * 日本語では 1 段落を 1 行の長文で書くしかなくなり、書き方の選択肢が 1 つ潰れていた。
 *
 * **これは Markdown 方言の追加ではなく、描画時の CJK 組版**として入れている。
 * ファイルの中身は CommonMark のまま一切変えない（principles.md §5）。
 * 両側が CJK のときだけ詰めるので、英文の語間の空白はそのまま残る。
 *
 * 行末が inline 要素で切れている場合（`日本語\n**強調**` など）も同じ扱いにするため、
 * 節点をまたいで前後の 1 文字を見る。
 */
function compactCjkLineBreaks() {
  return (tree: MdastRoot) => {
    visit(tree, (node) => {
      const children = (node as unknown as TextLike).children;
      if (!children) return;

      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (!child || child.type !== "text" || typeof child.value !== "string") continue;
        if (!child.value.includes("\n")) continue;

        // 節点の端に来た改行は、隣の節点の文字と突き合わせる。
        const beforeNode = lastCharOf(children[i - 1]);
        const afterNode = firstCharOf(children[i + 1]);

        child.value = child.value.replace(/\n/g, (_match, offset: number, whole: string) => {
          const left = offset > 0 ? whole[offset - 1] : beforeNode;
          const right = offset + 1 < whole.length ? whole[offset + 1] : afterNode;
          if (!left || !right) return "\n";
          return CJK.test(left) && CJK.test(right) ? "" : "\n";
        });
      }
    });
  };
}

/**
 * リンクと画像へ印を付ける。
 *
 * ここでは遷移させない。href は残したまま data 属性で種別を伝え、
 * 実際の挙動は Preview コンポーネントの click ハンドラが決める（U-023）。
 */
function decorateLinksAndImagesTree(tree: HastRoot, options: RenderOptions): void {
  visit(tree, "element", (node: Element) => {
    if (node.tagName === "a") {
      const href = typeof node.properties?.href === "string" ? node.properties.href : "";
      if (!href) return;
      if (EXTERNAL.test(href) || /^mailto:/i.test(href)) {
        node.properties = { ...node.properties, dataLink: "external" };
      } else if (PROTOCOL.test(href)) {
        // file: など。開かない（U-023）。
        node.properties = { ...node.properties, dataLink: "blocked" };
      } else if (/\.(md|markdown)(#.*)?$/i.test(href)) {
        node.properties = { ...node.properties, dataLink: "document" };
      } else if (href.startsWith("#")) {
        node.properties = { ...node.properties, dataLink: "anchor" };
      } else {
        node.properties = { ...node.properties, dataLink: "blocked" };
      }
      return;
    }

    if (node.tagName === "img") {
      const src = typeof node.properties?.src === "string" ? node.properties.src : "";
      if (!src) return;
      if (EXTERNAL.test(src) || PROTOCOL.test(src)) {
        // 外部画像は読み込まない（U-023）。src を落として alt を残す。
        const { src: _drop, ...rest } = node.properties ?? {};
        node.properties = { ...rest, dataImage: "blocked" };
        return;
      }
      if (options.baseDir && options.resolveAsset) {
        node.properties = {
          ...node.properties,
          src: options.resolveAsset(joinPath(options.baseDir, src)),
        };
      }
    }
  });
}

/**
 * トップレベルの要素へ、対応する本文の行番号を振る（ADR-012）。
 *
 * 入れ子まで振らないのは、scroll 同期に必要なのが「画面の縦位置と行の対応」だけで、
 * 段落の内側の行まで分かっても精度が上がらないため。属性も少なくて済む。
 */
export const SOURCE_LINE_ATTR = "data-source-line";

function addSourceLinesTree(tree: HastRoot): void {
  for (const node of tree.children) {
    if (node.type !== "element") continue;
    const line = node.position?.start.line;
    if (line == null) continue;
    node.properties = { ...node.properties, dataSourceLine: String(line) };
  }
}

/**
 * タスクリストのチェックボックスへ、そのリスト項目の行番号を振り、`disabled` を外す。
 *
 * Preview のクリックで本文の `[ ]` を反転させるために、どの行を書き換えるかを DOM に持たせる。
 * `data-source-line` と分けているのは、scroll 同期があの属性をトップレベルの対応表として
 * 総なめするため（ADR-012）。入れ子の li にまで振ると対応表が汚れる。
 * 書き出し HTML に残っても害はないので、sourceLines の指定に関わらず常に付ける。
 */
export const TASK_LINE_ATTR = "data-task-line";

/**
 * remark-gfm はチェックボックスを li の先頭か、li の先頭の p の先頭に置く。
 * loose なリストでは p の前に改行の text が挟まるので、空白だけの text は読み飛ばす。
 */
function taskCheckboxOf(li: Element): Element | undefined {
  const head = li.children.find(
    (child) => !(child.type === "text" && child.value.trim() === ""),
  );
  if (head?.type !== "element") return undefined;
  if (head.tagName === "p") return taskCheckboxOf(head);
  return head.tagName === "input" && head.properties?.type === "checkbox" ? head : undefined;
}

function markTaskLines() {
  return (tree: HastRoot) => {
    visit(tree, "element", (node: Element) => {
      if (node.tagName !== "li") return;
      const line = node.position?.start.line;
      const input = taskCheckboxOf(node);
      if (line == null || !input) return;
      const { disabled: _drop, ...rest } = input.properties ?? {};
      input.properties = { ...rest, dataTaskLine: String(line) };
    });
  };
}

/**
 * fence の言語を `<pre data-language>` に写す。
 *
 * 紙面（print.css）がコードブロックの隅に言語名を出すのに使う（ADR-021）。
 * 値は sanitize が通した `language-*` クラスから取るので、書き手の入力そのままではない。
 */
function markCodeLanguage() {
  return (tree: HastRoot) => {
    visit(tree, "element", (node: Element) => {
      if (node.tagName !== "pre") return;
      const code = node.children.find(
        (child): child is Element => child.type === "element" && child.tagName === "code",
      );
      const classes = code?.properties?.className;
      const language = (Array.isArray(classes) ? classes : [])
        .map(String)
        .find((name) => name.startsWith("language-"))
        ?.slice("language-".length);
      if (!language) return;
      node.properties = { ...node.properties, dataLanguage: language };
    });
  };
}

/** コードブロックを包む要素の class。ボタンはこの中で絶対配置する。 */
export const CODE_BLOCK_CLASS = "code-block";
/** コピーボタンの class。Preview の click ハンドラがこれで拾う。 */
export const COPY_BUTTON_CLASS = "code-copy";

/** 16px 格子の線画。形は deferred-icons.tsx の CopyIcon / CheckIcon と同じ。 */
function icon(name: "copy" | "check", shapes: Element[]): Element {
  return {
    type: "element",
    tagName: "svg",
    properties: { viewBox: "0 0 16 16", ariaHidden: "true", dataIcon: name },
    children: shapes,
  };
}

function copyIcon(): Element {
  return icon("copy", [
    {
      type: "element",
      tagName: "rect",
      properties: { x: "5.5", y: "5.5", width: "8", height: "8", rx: "1" },
      children: [],
    },
    { type: "element", tagName: "path", properties: { d: "M3.5 10.5v-7h7" }, children: [] },
  ]);
}

function checkIcon(): Element {
  return icon("check", [
    { type: "element", tagName: "path", properties: { d: "m3.5 8.5 3 3 6-7" }, children: [] },
  ]);
}

/**
 * `<pre><code>` を `<div class="code-block">` で包み、末尾にコピーボタンを置く。
 *
 * ボタンを `pre` の中に置かないのは、`pre` が横スクロールする箱だから。
 * 中に置くと絶対配置でも内容と一緒に流れて、長い行では右上から消える。
 * 包む側に置けば、`pre` がどれだけスクロールしても隅に留まる。
 *
 * sanitize の**後**に走らせる。書き手の HTML に同じ形があっても、ここで作るものだけが
 * ボタンになり、逆に sanitize がボタンを剥がすこともない。
 */
function addCopyButtonsTree(tree: HastRoot): void {
  visit(tree, "element", (node: Element, index, parent) => {
    if (node.tagName !== "pre" || index == null || !parent) return;
    const hasCode = node.children.some(
      (child) => child.type === "element" && child.tagName === "code",
    );
    if (!hasCode) return;

    const button: Element = {
      type: "element",
      tagName: "button",
      properties: { type: "button", className: [COPY_BUTTON_CLASS], ariaLabel: "コードをコピー" },
      children: [copyIcon(), checkIcon()],
    };
    parent.children[index] = {
      type: "element",
      tagName: "div",
      properties: { className: [CODE_BLOCK_CLASS] },
      children: [node, button],
    };
    return SKIP;
  });
}

// sanitize schema。GitHub 相当に、見出し id とコードの言語クラス、
// リンク種別の data 属性を足す。script と on* は既定で落ちる。
const schema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    "*": [
      ...(defaultSchema.attributes?.["*"] ?? []),
      "id",
      "className",
      // ADR-012。値は数字だけ（addSourceLines が付ける）。
      "dataSourceLine",
    ],
    a: [...(defaultSchema.attributes?.a ?? []), "dataLink"],
    img: [...(defaultSchema.attributes?.img ?? []), "dataImage"],
    // dataTaskLine の値は数字だけ（markTaskLines が付ける）。
    input: [...(defaultSchema.attributes?.input ?? []), "checked", "type", "dataTaskLine"],
  },
  required: {
    ...defaultSchema.required,
    // 既定は input へ disabled を必ず付け直す。Preview でクリックさせるので外す。
    input: { type: "checkbox" },
  },
  protocols: {
    ...defaultSchema.protocols,
    // Tauri の asset protocol。Windows では http://asset.localhost へ解決される。
    src: [...(defaultSchema.protocols?.src ?? []), "asset"],
  },
};

interface RenderJob {
  options: RenderOptions;
  slug: Slugger;
  headings: Heading[];
}

let cachedProcessor: ReturnType<typeof createProcessor> | null = null;

function createProcessor() {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(() => (tree: MdastRoot, file) => {
      const job = file.data.quietJob as RenderJob;
      job.headings = collectHeadings(tree, job.slug);
    })
    // HTML へ変換する前に、mdast の段階で改行を詰める（ADR-017）。
    .use(compactCjkLineBreaks)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(() => (tree: HastRoot, file) => {
      const job = file.data.quietJob as RenderJob;
      decorateLinksAndImagesTree(tree, job.options);
    })
    .use(markTaskLines)
    .use(() => (tree: HastRoot, file) => {
      const job = file.data.quietJob as RenderJob;
      if (job.options.sourceLines) addSourceLinesTree(tree);
    })
    .use(rehypeSanitize, schema)
    // Sanitize の**後**に走らせる。highlight が読むのは sanitize 済みの text だけになり、
    // 生成される span も自前のものだけになる。
    .use(rehypeHighlight, {
      // 言語指定のない fence は推定しない。外すと散文や擬似コードにも色が付く。
      detect: false,
      // 未登録の言語は素のまま出す（例外にしない）。
      plainText: ["text", "plain", "txt"],
    })
    .use(markCodeLanguage)
    .use(() => (tree: HastRoot, file) => {
      const job = file.data.quietJob as RenderJob;
      if (job.options.copyButtons) addCopyButtonsTree(tree);
    })
    .use(rehypeStringify)
    .freeze();
}

function getProcessor() {
  return (cachedProcessor ??= createProcessor());
}

const MAX_RENDER_CACHE = 512;
const MAX_CACHEABLE_LENGTH = 60_000;
/**
 * 512 件の LRU 境界を超える文書（例: 513 見出し）で 1 件編集時に全件再解析（スラッシング）
 * しないための、直前文書 1 件ぶんの作業集合キャッシュ上限。呼び出しごとに丸ごと差し替える。
 */
const MAX_DOC_SECTION_CACHE = 4096;
const MAX_DOC_CACHE_CHARS = 4_000_000;
const renderCache = new Map<string, RenderResult>();
let lastDocumentSections = new Map<string, RenderResult>();
const resolverIds = new WeakMap<NonNullable<RenderOptions["resolveAsset"]>, number>();
let nextResolverId = 1;

let renderParseCount = 0;
let renderCacheHitCount = 0;

function resolverIdOf(fn: RenderOptions["resolveAsset"]): number {
  if (!fn) return 0;
  let id = resolverIds.get(fn);
  if (id == null) {
    id = nextResolverId++;
    resolverIds.set(fn, id);
  }
  return id;
}

function cacheKeyOf(source: string, options: RenderOptions): string {
  const flags = (options.sourceLines ? 1 : 0) | (options.copyButtons ? 2 : 0);
  return `${options.baseDir ?? ""}\0${resolverIdOf(options.resolveAsset)}\0${flags}\0${source}`;
}

function getCached(key: string): RenderResult | undefined {
  const hit = renderCache.get(key);
  if (!hit) return undefined;
  renderCacheHitCount++;
  renderCache.delete(key);
  renderCache.set(key, hit);
  return hit;
}

function setCached(key: string, sourceLength: number, result: RenderResult): void {
  if (sourceLength > MAX_CACHEABLE_LENGTH) return;
  if (renderCache.size >= MAX_RENDER_CACHE) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) renderCache.delete(oldest);
  }
  renderCache.set(key, result);
}

function processChunk(source: string, options: RenderOptions, slug: Slugger): RenderResult {
  renderParseCount++;
  const job: RenderJob = { options, slug, headings: [] };
  const file = getProcessor().processSync({ value: source, data: { quietJob: job } });
  return { html: String(file), headings: job.headings };
}

/** テスト・回帰ガード用: remark パース回数とキャッシュヒット回数を返す。 */
export function getMarkdownRenderStats(): { parses: number; cacheHits: number } {
  return { parses: renderParseCount, cacheHits: renderCacheHitCount };
}

/** テスト・回帰ガード用: 描画キャッシュと統計を初期化する。 */
export function resetMarkdownRenderCache(): void {
  renderCache.clear();
  lastDocumentSections.clear();
  renderParseCount = 0;
  renderCacheHitCount = 0;
}

export function renderMarkdown(body: string, options: RenderOptions = {}): RenderResult {
  const key = cacheKeyOf(body, options);
  const cached = getCached(key);
  if (cached) return cached;
  const result = processChunk(body, options, slugger());
  setCached(key, body.length, result);
  return result;
}

/**
 * Preview 向けのセクション分割レンダリング。
 *
 * 未編集のセクションはキャッシュされた HTML をそのまま再利用し、編集されたセクションだけを
 * 再パース・再 highlight する。同名見出しが複数セクションに現れた場合も、文書全体の
 * slug 連番と一致するよう衝突セクションだけ連番付きで再描画する。
 */
export function renderMarkdownSections(
  body: string,
  options: RenderOptions = {},
): RenderedSection[] {
  const sections = splitMarkdownSections(body);
  if (sections.length === 1) {
    const first = sections[0]!;
    return [{ startLine: first.startLine, html: renderMarkdown(first.text, options).html }];
  }

  const globalSlug = slugger();
  const rendered: RenderedSection[] = [];
  const nextDocSections = new Map<string, RenderResult>();
  let nextDocChars = 0;
  // LRU 容量を超える文書では同パス内で先頭エントリを追い出さない（スキャン耐性）。
  const scanExceedsLru = sections.length > MAX_RENDER_CACHE;

  for (const section of sections) {
    const key = cacheKeyOf(section.text, options);
    let standalone = nextDocSections.get(key) ?? lastDocumentSections.get(key);
    if (standalone) {
      renderCacheHitCount++;
    } else {
      standalone = getCached(key);
    }
    if (!standalone) {
      standalone = processChunk(section.text, options, slugger());
      if (!scanExceedsLru || renderCache.size < MAX_RENDER_CACHE) {
        setCached(key, section.text.length, standalone);
      }
    }
    if (
      section.text.length <= MAX_CACHEABLE_LENGTH &&
      !nextDocSections.has(key) &&
      nextDocSections.size < MAX_DOC_SECTION_CACHE &&
      nextDocChars + section.text.length <= MAX_DOC_CACHE_CHARS
    ) {
      nextDocSections.set(key, standalone);
      nextDocChars += section.text.length;
    }

    if (standalone.headings.length === 0) {
      rendered.push({ startLine: section.startLine, html: standalone.html });
      continue;
    }

    // 既出の見出し id と重ならないセクションでは Map の全コピー（O(N^2)）を避ける。
    let mayCollide = false;
    for (const h of standalone.headings) {
      if (globalSlug.has(h.id)) {
        mayCollide = true;
        break;
      }
    }

    if (!mayCollide) {
      for (const h of standalone.headings) globalSlug(h.text);
      rendered.push({ startLine: section.startLine, html: standalone.html });
      continue;
    }

    const beforeSlug = globalSlug.clone();
    let collided = false;
    for (const h of standalone.headings) {
      if (globalSlug(h.text) !== h.id) collided = true;
    }

    if (!collided) {
      rendered.push({ startLine: section.startLine, html: standalone.html });
    } else {
      // 先行セクションと同名の見出しがあるセクションだけ、文書通しの slugger で描画する。
      const adjusted = processChunk(section.text, options, beforeSlug);
      rendered.push({ startLine: section.startLine, html: adjusted.html });
    }
  }

  lastDocumentSections = nextDocSections;
  return rendered;
}
