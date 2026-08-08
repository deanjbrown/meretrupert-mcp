import type { SearchSource } from "../types/api";

export interface RagResult {
  answer: string;
  sources: SearchSource[];
}

/**
 * Consume a Meet Rupert RAG stream (`text/event-stream`). Both the one-shot
 * search endpoint and the threaded chat endpoint emit the same protocol: a
 * series of `data: <json>` lines where each JSON object is one of
 *   { type: "chunk",   content }   — incremental LLM text delta
 *   { type: "sources", sources }   — source documents (after the text)
 *   { type: "done" }               — stream complete
 *   { type: "error",   message }   — server-side failure
 *
 * We accumulate the chunks into the full answer, capture the sources, and
 * resolve on `done`. An `error` event rejects.
 */
export async function consumeRagStream(response: Response): Promise<RagResult> {
  if (!response.body) {
    throw new Error("Streaming response had no body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let answer = "";
  let sources: SearchSource[] = [];
  let done = false;
  let buffer = "";

  const handleEvent = (raw: string): void => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const json = line.slice(5).trim();
    if (!json) return;

    let event: unknown;
    try {
      event = JSON.parse(json);
    } catch {
      return; // ignore malformed frames rather than aborting the whole answer
    }

    const e = event as { type?: string; content?: string; sources?: SearchSource[]; message?: string };
    switch (e.type) {
      case "chunk":
        if (typeof e.content === "string") answer += e.content;
        break;
      case "sources":
        if (Array.isArray(e.sources)) sources = e.sources;
        break;
      case "done":
        done = true;
        break;
      case "error":
        throw new Error(e.message ?? "The AI stream returned an error");
    }
  };

  for (;;) {
    const { value, done: streamDone } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });

    // SSE frames are separated by blank lines; process any complete ones.
    let sep: number;
    while ((sep = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 1);
      handleEvent(line);
    }

    if (streamDone) break;
  }

  // Flush any trailing partial line.
  if (buffer.trim()) handleEvent(buffer);

  if (!done && answer === "") {
    throw new Error("The AI stream closed without returning an answer");
  }

  return { answer: answer.trim(), sources };
}
