import { config as loadDotenv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// Resolve .env relative to this file, not process.cwd(). When the MCP server is
// launched by a host like Claude Desktop, cwd is the host's working directory,
// not the project root, so the default dotenv lookup would silently find nothing.
const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, "..");
loadDotenv({ path: resolve(projectRoot, ".env") });

import type { ZodObject, ZodRawShape } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuthManager } from "./client/auth";
import { MeetRupertClient } from "./client/api";
import { TOOL_TIMEOUT_MS } from "./lib/constants";

// Tools — Documentation
import {
  searchDocumentsDefinition,
  searchDocumentsHandler,
  readDocumentDefinition,
  readDocumentHandler,
  createDocumentDefinition,
  createDocumentHandler,
  updateDocumentDefinition,
  updateDocumentHandler,
  listCategoriesDefinition,
  listCategoriesHandler,
} from "./tools/documents";

// Tools — Attachments
import {
  createAttachmentDefinition,
  createAttachmentHandler,
  listAttachmentsDefinition,
  listAttachmentsHandler,
  downloadAttachmentDefinition,
  downloadAttachmentHandler,
  deleteAttachmentDefinition,
  deleteAttachmentHandler,
} from "./tools/attachments";

// Tools — Ask the AI
import {
  askAiDefinition,
  askAiHandler,
  createChatThreadDefinition,
  createChatThreadHandler,
  askInThreadDefinition,
  askInThreadHandler,
  listChatThreadsDefinition,
  listChatThreadsHandler,
} from "./tools/ask";

const server = new McpServer({
  name: "meetrupert",
  version: "1.0.0",
});

const auth = new AuthManager();
const client = new MeetRupertClient(auth);

type ToolHandler<I> = (input: I, client: MeetRupertClient) => Promise<string>;

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ZodObject<ZodRawShape>;
}

/** Reject a handler that exceeds the wall-clock budget. */
function withTimeout<T>(promise: Promise<T>, name: string): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`tool "${name}" timed out after ${TOOL_TIMEOUT_MS / 1000}s`));
    }, TOOL_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// Register a tool: hand the raw zod shape to the SDK (which validates params
// before calling us) and wrap the handler in timeout + error handling that
// surfaces messages safely as MCP content.
function registerTool<I>(definition: ToolDefinition, handler: ToolHandler<I>): void {
  server.tool(
    definition.name,
    definition.description,
    definition.inputSchema.shape,
    async (params) => {
      try {
        const text = await withTimeout(handler(params as I, client), definition.name);
        return { content: [{ type: "text" as const, text }] };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${message}` }],
          isError: true,
        };
      }
    },
  );
}

// ── Register all 13 tools ──────────────────────────────────────────

// Documentation (5)
registerTool(searchDocumentsDefinition, searchDocumentsHandler);
registerTool(readDocumentDefinition, readDocumentHandler);
registerTool(createDocumentDefinition, createDocumentHandler);
registerTool(updateDocumentDefinition, updateDocumentHandler);
registerTool(listCategoriesDefinition, listCategoriesHandler);

// Attachments (4)
registerTool(createAttachmentDefinition, createAttachmentHandler);
registerTool(listAttachmentsDefinition, listAttachmentsHandler);
registerTool(downloadAttachmentDefinition, downloadAttachmentHandler);
registerTool(deleteAttachmentDefinition, deleteAttachmentHandler);

// Ask the AI (4)
registerTool(askAiDefinition, askAiHandler);
registerTool(createChatThreadDefinition, createChatThreadHandler);
registerTool(askInThreadDefinition, askInThreadHandler);
registerTool(listChatThreadsDefinition, listChatThreadsHandler);

// ── Start ───────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Meet Rupert MCP server running (base: ${auth.getBaseUrl()})`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
