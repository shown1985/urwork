import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../../..");
const mcpEntry = resolve(repoRoot, "packages/cli/src/mcp-stdio.ts");

interface RpcResponse {
  readonly jsonrpc: string;
  readonly id?: number | string | null;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

describe("@urwork/cli zero-dependency MCP stdio server", () => {
  it("handles initialize, tools/list, and tools/call over newline-delimited JSON-RPC stdio", async () => {
    const child = spawn(process.execPath, [mcpEntry], {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const messages: RpcResponse[] = [];
    let buffer = "";
    const stderrChunks: string[] = [];

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          messages.push(JSON.parse(line) as RpcResponse);
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    const waitForCount = async (count: number) => {
      const deadline = Date.now() + 5000;
      while (messages.length < count) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for ${count} MCP responses (got ${messages.length}; stderr=${stderrChunks.join("")})`,
          );
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    const send = (payload: unknown) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", clientInfo: { name: "test", version: "0.1" } },
    });
    await waitForCount(1);
    assert.equal(messages[0]?.id, 1);
    assert.equal(
      (messages[0]?.result?.serverInfo as { name: string }).name,
      "urwork",
    );

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await waitForCount(2);
    const tools = messages[1]?.result?.tools as { name: string; inputSchema: { type: string } }[];
    assert.equal(tools.length, 17);
    for (const expected of [
      "urwork_orca_doctor",
      "urwork_install",
      "urwork_dispatch",
      "urwork_attach",
      "urwork_cleanup",
      "urwork_forge_issue",
      "urwork_forge_pr",
      "urwork_forge_review",
    ]) {
      assert.ok(tools.some((t) => t.name === expected), `Missing MCP tool ${expected}`);
    }
    assert.ok(tools.every((t) => t.inputSchema.type === "object"));

    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "urwork_status", arguments: {} },
    });
    await waitForCount(3);
    const statusRes = messages[2]?.result as {
      content: { text: string }[];
      isError: boolean;
    };
    assert.equal(statusRes.isError, false);
    assert.ok(statusRes.content[0]?.text.includes("mcp:stdio (ready)"));

    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "urwork_intake",
        arguments: { quadrant: "Q2", files: 3, bugfix: true },
      },
    });
    await waitForCount(4);
    const intakeRes = messages[3]?.result as {
      content: { text: string }[];
      isError: boolean;
    };
    assert.equal(intakeRes.isError, false);
    assert.equal(JSON.parse(intakeRes.content[0]!.text).track, "track-1");

    send({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "urwork_check_family",
        arguments: {
          authorModel: "claude-opus-5-5",
          reviewerModel: "claude-sonnet-5-5",
        },
      },
    });
    await waitForCount(5);
    const famFailRes = messages[4]?.result as {
      content: { text: string }[];
      isError: boolean;
    };
    assert.equal(famFailRes.isError, true);
    assert.equal(JSON.parse(famFailRes.content[0]!.text).passed, false);

    send({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "urwork_dispatch",
        arguments: {
          branch: "feat/mcp-smoke",
          role: "software-builder",
          dryRun: true,
        },
      },
    });
    await waitForCount(6);
    const dispatchRes = messages[5]?.result as {
      content: { text: string }[];
      isError: boolean;
    };
    assert.equal(dispatchRes.isError, false);
    assert.equal(JSON.parse(dispatchRes.content[0]!.text).dryRun, true);

    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.once("close", (code) => resolveExit(code));
    });
    assert.equal(exitCode, 0);
  });
});
