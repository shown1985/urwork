#!/usr/bin/env node
import { runCliCommand } from "./commands.ts";
import { URWORK_MCP_TOOLS, mcpArgsToCliArgv } from "./mcp-catalog.ts";

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

type FramingMode = "ndjson" | "content-length";

let detectedFraming: FramingMode = "ndjson";

function writeMessage(payload: unknown): void {
  const json = JSON.stringify(payload);
  if (detectedFraming === "content-length") {
    const byteLen = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function sendResult(id: string | number | null, result: unknown): void {
  writeMessage({
    jsonrpc: "2.0",
    id,
    result,
  });
}

function sendError(
  id: string | number | null,
  code: number,
  message: string,
): void {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
}

async function handleRequest(msg: JsonRpcRequest): Promise<void> {
  const method = msg.method;
  const hasId = msg.id !== undefined;
  const id = msg.id ?? null;

  if (!method || typeof method !== "string") {
    if (hasId) sendError(id, -32600, "Invalid JSON-RPC request: missing method");
    return;
  }

  if (method === "notifications/initialized" || !hasId) {
    return;
  }

  if (method === "initialize") {
    const reqProtocol =
      typeof msg.params?.protocolVersion === "string"
        ? msg.params.protocolVersion
        : "2024-11-05";
    sendResult(id, {
      protocolVersion: reqProtocol,
      capabilities: {
        tools: {},
      },
      serverInfo: {
        name: "urwork",
        version: "0.1.0",
      },
    });
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, {
      tools: URWORK_MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    });
    return;
  }

  if (method === "tools/call") {
    const params = msg.params ?? {};
    const toolName = params.name;
    const args =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (typeof toolName !== "string" || toolName.length === 0) {
      sendError(id, -32602, "tools/call requires string params.name");
      return;
    }

    let argv: string[];
    try {
      argv = mcpArgsToCliArgv(toolName, args);
    } catch (err) {
      sendError(
        id,
        -32602,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    const outLines: string[] = [];
    const errLines: string[] = [];
    try {
      const exitCode = await runCliCommand(argv, {
        stdout: (line) => outLines.push(line),
        stderr: (line) => errLines.push(line),
      });
      const combined = [...outLines, ...errLines].join("\n").trim();
      sendResult(id, {
        content: [
          {
            type: "text",
            text: combined || (exitCode === 0 ? "ok" : `exit ${exitCode}`),
          },
        ],
        isError: exitCode !== 0,
      });
    } catch (err) {
      sendResult(id, {
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
        isError: true,
      });
    }
    return;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}

let buffer = Buffer.alloc(0);
let chain = Promise.resolve();

function enqueueRawJson(raw: string): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  chain = chain.then(async () => {
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    await handleRequest(parsed);
  });
}

function drainBuffer(): void {
  while (buffer.length > 0) {
    const headPreview = buffer.subarray(0, Math.min(buffer.length, 32)).toString("utf8");
    if (/^Content-Length:/i.test(headPreview)) {
      detectedFraming = "content-length";
      const sepCrlf = buffer.indexOf("\r\n\r\n");
      const sepLf = buffer.indexOf("\n\n");
      const sepIdx = sepCrlf !== -1 ? sepCrlf : sepLf;
      const sepLen = sepCrlf !== -1 ? 4 : 2;
      if (sepIdx === -1) return;

      const header = buffer.subarray(0, sepIdx).toString("utf8");
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match || !match[1]) {
        buffer = buffer.subarray(sepIdx + sepLen);
        sendError(null, -32700, "Invalid Content-Length header");
        continue;
      }
      const len = Number(match[1]);
      if (buffer.length < sepIdx + sepLen + len) return;

      const body = buffer.subarray(sepIdx + sepLen, sepIdx + sepLen + len).toString("utf8");
      buffer = buffer.subarray(sepIdx + sepLen + len);
      enqueueRawJson(body);
      continue;
    }

    const nlIdx = buffer.indexOf(0x0a);
    if (nlIdx === -1) return;
    const line = buffer.subarray(0, nlIdx).toString("utf8");
    buffer = buffer.subarray(nlIdx + 1);
    enqueueRawJson(line);
  }
}

process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  drainBuffer();
});

process.stdin.on("end", () => {
  if (buffer.length > 0) {
    const trailing = buffer.toString("utf8").trim();
    buffer = Buffer.alloc(0);
    if (trailing && !/^Content-Length:/i.test(trailing)) {
      enqueueRawJson(trailing);
    }
  }
  void chain;
});
