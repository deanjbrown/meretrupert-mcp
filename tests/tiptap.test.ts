import { describe, it, expect } from "vitest";
import {
  collectImageNodes,
  markdownToTiptap,
  tiptapToMarkdown,
} from "../src/lib/tiptap";

const ORG = "11111111-2222-3333-4444-555555555555";
const OTHER_ORG = "99999999-8888-7777-6666-555555555555";
const IMAGE_ID = "3f8a1c92-5b7e-4d21-9f6a-0c4e2b8d7a13.png";
const IMAGE_KEY = `orgs/${ORG}/images/${IMAGE_ID}`;

describe("markdownToTiptap", () => {
  it("maps block types to the right Tiptap nodes", () => {
    const md = [
      "# Title",
      "",
      "A paragraph.",
      "",
      "- one",
      "- two",
      "",
      "1. first",
      "2. second",
      "",
      "> quoted",
      "",
      "```js",
      "const x = 1;",
      "```",
      "",
      "---",
    ].join("\n");

    const doc = markdownToTiptap(md);
    expect(doc.type).toBe("doc");
    expect(doc.content.map((n) => n.type)).toEqual([
      "heading",
      "paragraph",
      "bulletList",
      "orderedList",
      "blockquote",
      "codeBlock",
      "horizontalRule",
    ]);
  });

  it("captures heading levels", () => {
    const doc = markdownToTiptap("### Deep");
    expect(doc.content[0].type).toBe("heading");
    expect(doc.content[0].attrs?.level).toBe(3);
  });

  it("parses inline bold, italic and code marks", () => {
    const doc = markdownToTiptap("normal **bold** _italic_ `code`");
    const inline = doc.content[0].content ?? [];
    const markFor = (text: string) =>
      (inline.find((n) => "text" in n && n.text === text) as { marks?: { type: string }[] } | undefined)
        ?.marks?.[0]?.type;
    expect(markFor("bold")).toBe("bold");
    expect(markFor("italic")).toBe("italic");
    expect(markFor("code")).toBe("code");
  });

  it("preserves code block language and body", () => {
    const doc = markdownToTiptap("```python\nprint(1)\n```");
    const block = doc.content[0];
    expect(block.type).toBe("codeBlock");
    expect(block.attrs?.language).toBe("python");
    expect((block.content?.[0] as { text: string }).text).toBe("print(1)");
  });

  it("produces an empty doc for empty input", () => {
    expect(markdownToTiptap("").content).toEqual([]);
  });
});

describe("tiptapToMarkdown", () => {
  it("returns empty string for null/invalid content", () => {
    expect(tiptapToMarkdown(null)).toBe("");
    expect(tiptapToMarkdown(undefined)).toBe("");
    expect(tiptapToMarkdown("not an object")).toBe("");
  });

  it("renders a heading and paragraph", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Hi" }] },
        { type: "paragraph", content: [{ type: "text", text: "Body" }] },
      ],
    };
    expect(tiptapToMarkdown(doc)).toBe("## Hi\n\nBody");
  });

  it("serializes bold/italic/code marks back to Markdown", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b", marks: [{ type: "bold" }] },
            { type: "text", text: "c", marks: [{ type: "italic" }] },
            { type: "text", text: "d", marks: [{ type: "code" }] },
          ],
        },
      ],
    };
    expect(tiptapToMarkdown(doc)).toBe("a**b***c*`d`");
  });
});

describe("round-trip", () => {
  it("is structurally stable across markdown -> tiptap -> markdown -> tiptap", () => {
    const md = [
      "# Getting Started",
      "",
      "Intro with **bold** and `code`.",
      "",
      "## Steps",
      "",
      "- First",
      "- Second",
      "",
      "1. One",
      "2. Two",
      "",
      "> note",
      "",
      "```js",
      "const x = 1;",
      "```",
      "",
      "---",
      "",
      "End.",
    ].join("\n");

    const first = markdownToTiptap(md);
    const back = tiptapToMarkdown(first);
    const second = markdownToTiptap(back);

    expect(second.content.map((n) => n.type)).toEqual(first.content.map((n) => n.type));
  });

  it("round-trips list item text", () => {
    const md = "- alpha\n- beta";
    expect(tiptapToMarkdown(markdownToTiptap(md))).toBe("- alpha\n- beta");
  });
});

describe("images", () => {
  it("parses a standalone image line into an image node", () => {
    const doc = markdownToTiptap(`![A screenshot](${IMAGE_KEY})`);
    expect(doc.content).toHaveLength(1);
    expect(doc.content[0].type).toBe("image");
    expect(doc.content[0].attrs).toEqual({
      src: IMAGE_KEY,
      alt: "A screenshot",
      title: null,
    });
  });

  it("parses an optional title", () => {
    const doc = markdownToTiptap(`![alt](${IMAGE_KEY} "Hover text")`);
    expect(doc.content[0].attrs?.title).toBe("Hover text");
  });

  it("treats empty alt text as null rather than an empty string", () => {
    const doc = markdownToTiptap(`![](${IMAGE_KEY})`);
    expect(doc.content[0].attrs?.alt).toBeNull();
  });

  it("renders an image node as an attachment ref when the org is known", () => {
    const doc = {
      type: "doc",
      content: [{ type: "image", attrs: { src: IMAGE_KEY, alt: "Shot" } }],
    };
    expect(tiptapToMarkdown(doc, ORG)).toBe(`![Shot](attachment://${IMAGE_ID})`);
  });

  it("emits the raw key when no org is supplied", () => {
    const doc = {
      type: "doc",
      content: [{ type: "image", attrs: { src: IMAGE_KEY, alt: "Shot" } }],
    };
    expect(tiptapToMarkdown(doc)).toBe(`![Shot](${IMAGE_KEY})`);
  });

  it("passes an externally hosted image through unchanged", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "image", attrs: { src: "https://example.com/cat.png", alt: "Cat" } },
      ],
    };
    // Rewriting or dropping this would corrupt a document authored in the web UI.
    expect(tiptapToMarkdown(doc, ORG)).toBe("![Cat](https://example.com/cat.png)");
  });

  it("passes another workspace's key through rather than claiming it", () => {
    const foreign = `orgs/${OTHER_ORG}/images/${IMAGE_ID}`;
    const doc = {
      type: "doc",
      content: [{ type: "image", attrs: { src: foreign, alt: "x" } }],
    };
    expect(tiptapToMarkdown(doc, ORG)).toBe(`![x](${foreign})`);
  });

  it("no longer drops images on read — the regression this fixes", () => {
    // Before image support, an `image` node fell through to the default branch,
    // which emitted "" because image nodes have no `content`. A read/edit/write
    // cycle therefore destroyed every image in the document.
    const doc = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "T" }] },
        { type: "image", attrs: { src: IMAGE_KEY, alt: "kept" } },
      ],
    };
    const markdown = tiptapToMarkdown(doc, ORG);
    expect(markdown).toContain("attachment://");
    expect(markdown).not.toBe("# T");
  });

  it("round-trips an image through markdown -> tiptap -> markdown", () => {
    const md = `# Title\n\n![Step 4](attachment://${IMAGE_ID})\n\nAfter.`;

    // Simulating the save path: refs are resolved to keys before conversion.
    const resolved = md.replace(`attachment://${IMAGE_ID}`, IMAGE_KEY);
    const doc = markdownToTiptap(resolved);
    expect(doc.content.map((n) => n.type)).toEqual([
      "heading",
      "image",
      "paragraph",
    ]);

    expect(tiptapToMarkdown(doc, ORG)).toBe(md);
  });

  it("keeps an image inside a paragraph rather than discarding it", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "see " },
            { type: "image", attrs: { src: IMAGE_KEY, alt: "inline" } },
          ],
        },
      ],
    };
    expect(tiptapToMarkdown(doc, ORG)).toBe(
      `see ![inline](attachment://${IMAGE_ID})`,
    );
  });

  it("leaves an image sharing a line with prose as text", () => {
    // Block-level only, per the converter's documented scope. It must round-trip
    // as text rather than be silently dropped.
    const doc = markdownToTiptap(`Here: ![alt](${IMAGE_KEY}) done`);
    expect(doc.content[0].type).toBe("paragraph");
    expect(tiptapToMarkdown(doc)).toContain(IMAGE_KEY);
  });
});

describe("collectImageNodes", () => {
  it("finds images at any depth, in document order", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "image", attrs: { src: "a.png", alt: "first" } },
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [{ type: "image", attrs: { src: "b.png", alt: "nested" } }],
            },
          ],
        },
      ],
    };

    expect(collectImageNodes(doc)).toEqual([
      { src: "a.png", alt: "first" },
      { src: "b.png", alt: "nested" },
    ]);
  });

  it("returns nothing for empty or image-free content", () => {
    expect(collectImageNodes(null)).toEqual([]);
    expect(collectImageNodes(markdownToTiptap("# Just text"))).toEqual([]);
  });

  it("skips an image node with no src", () => {
    const doc = { type: "doc", content: [{ type: "image", attrs: {} }] };
    expect(collectImageNodes(doc)).toEqual([]);
  });
});
