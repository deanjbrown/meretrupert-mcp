/**
 * Meet Rupert stores document `content` as Tiptap ProseMirror JSON, which is
 * awkward for a language model to read or author directly. These converters let
 * the tools work in plain Markdown: `read_document` renders stored JSON to
 * Markdown, and `create_document` / `update_document` accept Markdown and wrap
 * it into a minimal valid Tiptap `doc`.
 *
 * The mapping is deliberately pragmatic — headings, paragraphs, bullet/ordered
 * lists, code blocks, blockquotes, horizontal rules, images, and inline bold /
 * italic / inline-code. Anything richer (tables, custom nodes) round-trips as
 * best-effort text rather than being dropped silently.
 *
 * Images are stored as Tiptap `image` nodes whose `src` is the bare storage key
 * (`orgs/<orgId>/images/<uuid>.<ext>`) — that is what the platform's own editor
 * persists. On the way out they are rendered as `![alt](attachment://<id>)` so a
 * document can be read, edited and written back without losing them; see
 * lib/attachmentRefs.ts for the resolution in the other direction.
 */

import { keyToId, keyToRef } from "./attachmentRefs";

// ── Tiptap node shapes (only what we produce / consume) ────────────────

interface TextNode {
  type: "text";
  text: string;
  marks?: Array<{ type: string }>;
}

interface Node {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Array<Node | TextNode>;
  text?: string;
  marks?: Array<{ type: string }>;
}

export interface TiptapDoc {
  type: "doc";
  content: Node[];
}

// ── Markdown → Tiptap ──────────────────────────────────────────────────

/** `![alt](src)` or `![alt](src "title")` occupying a whole line. */
const IMAGE_LINE_RE = /^!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"([^"]*)")?\s*\)$/;

/** Parse a single line of inline Markdown into an array of Tiptap text nodes. */
function parseInline(text: string): TextNode[] {
  const nodes: TextNode[] = [];
  // Ordered by marker length so `**` wins over `*`.
  const patterns: Array<{ re: RegExp; mark: string }> = [
    { re: /\*\*([^*]+)\*\*/, mark: "bold" },
    { re: /__([^_]+)__/, mark: "bold" },
    { re: /`([^`]+)`/, mark: "code" },
    { re: /\*([^*]+)\*/, mark: "italic" },
    { re: /_([^_]+)_/, mark: "italic" },
  ];

  let remaining = text;
  while (remaining.length > 0) {
    let best: { index: number; length: number; inner: string; mark: string } | null = null;
    for (const { re, mark } of patterns) {
      const m = re.exec(remaining);
      if (m && (best === null || m.index < best.index)) {
        best = { index: m.index, length: m[0].length, inner: m[1], mark };
      }
    }

    if (!best) {
      nodes.push({ type: "text", text: remaining });
      break;
    }

    if (best.index > 0) {
      nodes.push({ type: "text", text: remaining.slice(0, best.index) });
    }
    nodes.push({ type: "text", text: best.inner, marks: [{ type: best.mark }] });
    remaining = remaining.slice(best.index + best.length);
  }

  return nodes.filter((n) => n.text.length > 0);
}

/** Build a paragraph node, or an empty paragraph if the text is blank. */
function paragraph(text: string): Node {
  const inline = parseInline(text);
  return { type: "paragraph", content: inline.length > 0 ? inline : undefined };
}

function listItem(text: string): Node {
  return { type: "listItem", content: [paragraph(text)] };
}

/**
 * Convert a Markdown string into a minimal valid Tiptap document. Returns the
 * doc object (not serialized) so callers can size-check the JSON.
 */
export function markdownToTiptap(markdown: string): TiptapDoc {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const content: Node[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Code fence: ``` or ```lang … ```
    const fence = /^```(.*)$/.exec(trimmed);
    if (fence) {
      const language = fence[1].trim() || null;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // consume closing fence (or EOF)
      content.push({
        type: "codeBlock",
        attrs: { language },
        content: codeLines.length > 0 ? [{ type: "text", text: codeLines.join("\n") }] : undefined,
      });
      continue;
    }

    // Blank line → skip (paragraph boundaries are implicit).
    if (trimmed === "") {
      i++;
      continue;
    }

    // Horizontal rule.
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      content.push({ type: "horizontalRule" });
      i++;
      continue;
    }

    // Image on its own line: ![alt](src) or ![alt](src "title").
    //
    // Block-level only — the platform's Image extension is a block node, so an
    // image sharing a line with prose has nowhere valid to go. Such a line falls
    // through to the paragraph branch and round-trips as text rather than being
    // silently discarded.
    const image = IMAGE_LINE_RE.exec(trimmed);
    if (image) {
      const [, alt, src, title] = image;
      content.push({
        type: "image",
        attrs: {
          src,
          alt: alt.length > 0 ? alt : null,
          title: title ?? null,
        },
      });
      i++;
      continue;
    }

    // Heading.
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      content.push({
        type: "heading",
        attrs: { level: heading[1].length },
        content: parseInline(heading[2]),
      });
      i++;
      continue;
    }

    // Blockquote (consumes consecutive `>` lines into one quote).
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      content.push({ type: "blockquote", content: [paragraph(quoteLines.join(" "))] });
      continue;
    }

    // Bullet list (consecutive `- ` / `* ` / `+ ` items).
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: Node[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(listItem(lines[i].trim().replace(/^[-*+]\s+/, "")));
        i++;
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }

    // Ordered list (consecutive `1. ` items).
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: Node[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(listItem(lines[i].trim().replace(/^\d+\.\s+/, "")));
        i++;
      }
      content.push({ type: "orderedList", content: items });
      continue;
    }

    // Plain paragraph.
    content.push(paragraph(trimmed));
    i++;
  }

  return { type: "doc", content };
}

// ── Tiptap → Markdown ──────────────────────────────────────────────────

function isTextNode(node: Node | TextNode): node is TextNode {
  return node.type === "text";
}

/** Serialize a text node's marks back into Markdown markers. */
function serializeText(node: TextNode): string {
  let text = node.text ?? "";
  const marks = new Set((node.marks ?? []).map((m) => m.type));
  if (marks.has("code")) return "`" + text + "`"; // code is exclusive of other markers
  if (marks.has("bold")) text = `**${text}**`;
  if (marks.has("italic")) text = `*${text}*`;
  return text;
}

function serializeInline(
  nodes: Array<Node | TextNode> | undefined,
  orgId?: string,
): string {
  if (!nodes) return "";
  return nodes
    .map((n) => {
      if (isTextNode(n)) return serializeText(n);
      if (n.type === "hardBreak") return "\n";
      // Images are block nodes in the platform's editor, but handle a nested one
      // anyway — dropping an image is exactly the failure this is here to fix.
      if (n.type === "image") return serializeImage(n, orgId);
      // Unknown inline node with nested content — recurse best-effort.
      return serializeInline(n.content, orgId);
    })
    .join("");
}

/**
 * Render an image node as Markdown. A src under this org's storage prefix
 * becomes `attachment://<id>`, which resolveRefs can turn back into the same key
 * — so read → edit → update preserves the image. Anything else (an externally
 * hosted URL, or a key belonging to another org) is emitted verbatim so it
 * survives the round trip untouched rather than being rewritten or dropped.
 */
function serializeImage(node: Node, orgId?: string): string {
  const src = typeof node.attrs?.src === "string" ? node.attrs.src : "";
  if (!src) return "";

  const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt : "";
  const title = typeof node.attrs?.title === "string" ? node.attrs.title : "";

  const id = orgId ? keyToId(orgId, src) : null;
  const target = id ? keyToRef(id) : src;

  return `![${alt}](${target}${title ? ` "${title}"` : ""})`;
}

/** Inline content of a listItem's first (paragraph) child. */
function listItemInline(li: Node | TextNode): Array<Node | TextNode> | undefined {
  if (isTextNode(li)) return undefined;
  const first = li.content?.[0];
  if (!first || isTextNode(first)) return undefined;
  return first.content;
}

function serializeBlock(node: Node, orgId?: string, depth = 0): string {
  switch (node.type) {
    case "heading": {
      const level = typeof node.attrs?.level === "number" ? node.attrs.level : 1;
      return `${"#".repeat(level)} ${serializeInline(node.content, orgId)}`;
    }
    case "paragraph":
      return serializeInline(node.content, orgId);
    case "image":
      return serializeImage(node, orgId);
    case "codeBlock": {
      const language =
        typeof node.attrs?.language === "string" ? node.attrs.language : "";
      const code = (node.content ?? [])
        .map((n) => (isTextNode(n) ? n.text : ""))
        .join("");
      return "```" + language + "\n" + code + "\n```";
    }
    case "blockquote":
      return (node.content ?? [])
        .map((n) => serializeBlock(n as Node, orgId, depth))
        .join("\n")
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
    case "bulletList":
      return (node.content ?? [])
        .map((li) => `- ${serializeInline(listItemInline(li), orgId)}`)
        .join("\n");
    case "orderedList":
      return (node.content ?? [])
        .map((li, idx) => `${idx + 1}. ${serializeInline(listItemInline(li), orgId)}`)
        .join("\n");
    case "horizontalRule":
      return "---";
    default:
      // Unknown block — recurse into children, else emit nothing.
      return node.content ? serializeInline(node.content, orgId) : "";
  }
}

/**
 * Render stored Tiptap JSON to Markdown. Accepts the raw `content` value from
 * the API (which is typed `unknown`); returns "" for null/empty documents.
 *
 * Pass `orgId` to have this org's stored images rendered as `attachment://<id>`
 * refs, which resolveRefs accepts back unchanged. Without it, image srcs are
 * emitted as the raw storage keys — readable, but not round-trippable through
 * create_document / update_document.
 */
export function tiptapToMarkdown(content: unknown, orgId?: string): string {
  if (content == null || typeof content !== "object") return "";
  const doc = content as Node;
  const blocks = doc.content ?? [];
  return blocks
    .map((b) => serializeBlock(b as Node, orgId))
    .join("\n\n")
    .trim();
}

/** Every image node in a stored document, in document order. */
export function collectImageNodes(
  content: unknown,
): Array<{ src: string; alt: string | null }> {
  const found: Array<{ src: string; alt: string | null }> = [];

  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const n = node as Node;
    if (n.type === "image" && typeof n.attrs?.src === "string") {
      found.push({
        src: n.attrs.src,
        alt: typeof n.attrs.alt === "string" ? n.attrs.alt : null,
      });
    }
    for (const child of n.content ?? []) walk(child);
  };

  walk(content);
  return found;
}
