import { describe, it, expect } from "vitest";
import { consumeRagStream } from "../src/lib/sse";

/**
 * Build a streaming Response from raw string pieces. Splitting a single SSE
 * frame across pieces exercises the parser's cross-read buffering.
 */
function mockSseResponse(pieces: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  return new Response(stream);
}

const chunk = (content: string) => `data: ${JSON.stringify({ type: "chunk", content })}\n\n`;
const sources = (arr: unknown[]) => `data: ${JSON.stringify({ type: "sources", sources: arr })}\n\n`;
const done = () => `data: ${JSON.stringify({ type: "done" })}\n\n`;

describe("consumeRagStream", () => {
  it("accumulates chunks into the full answer and captures sources", async () => {
    const src = [{ documentId: "doc-1", title: "Guide", headingContext: "Intro" }];
    const res = mockSseResponse([
      chunk("Hello "),
      chunk("world"),
      sources(src),
      done(),
    ]);

    const result = await consumeRagStream(res);
    expect(result.answer).toBe("Hello world");
    expect(result.sources).toEqual(src);
  });

  it("reassembles a frame split across reads", async () => {
    const frame = chunk("split answer");
    const mid = Math.floor(frame.length / 2);
    const res = mockSseResponse([frame.slice(0, mid), frame.slice(mid), done()]);

    const result = await consumeRagStream(res);
    expect(result.answer).toBe("split answer");
  });

  it("handles multiple frames arriving in one read", async () => {
    const res = mockSseResponse([chunk("a") + chunk("b") + done()]);
    const result = await consumeRagStream(res);
    expect(result.answer).toBe("ab");
  });

  it("throws when the stream emits an error event", async () => {
    const res = mockSseResponse([
      chunk("partial"),
      `data: ${JSON.stringify({ type: "error", message: "boom" })}\n\n`,
    ]);
    await expect(consumeRagStream(res)).rejects.toThrow("boom");
  });

  it("throws when the stream closes without any answer", async () => {
    const res = mockSseResponse([]);
    await expect(consumeRagStream(res)).rejects.toThrow(/without returning an answer/);
  });

  it("ignores malformed data frames rather than aborting", async () => {
    const res = mockSseResponse([
      "data: {not valid json}\n\n",
      chunk("ok"),
      done(),
    ]);
    const result = await consumeRagStream(res);
    expect(result.answer).toBe("ok");
  });

  it("defaults sources to an empty array when none are sent", async () => {
    const res = mockSseResponse([chunk("no sources"), done()]);
    const result = await consumeRagStream(res);
    expect(result.sources).toEqual([]);
  });
});
