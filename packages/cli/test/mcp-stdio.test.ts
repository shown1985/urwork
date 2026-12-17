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
      (messages[0]?.result?.serverInfo as { name: string; role: string }).name,
      "urwork",
    );
    assert.equal(
      (messages[0]?.result?.serverInfo as { name: string; role: string }).role,
      "lead",
    );

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await waitForCount(2);
    const tools = messages[1]?.result?.tools as { name: string; inputSchema: { type: string } }[];
    assert.equal(tools.length, 18);
    for (const expected of [
      "urwork_orca_doctor",
      "urwork_route",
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

  it("enforces fail-closed role-scoped MCP tool isolation for --role advisor, --role pmo, URWORK_MCP_ROLE, and rejects invalid roles", async () => {
    const runSession = async (
      args: readonly string[],
      env: NodeJS.ProcessEnv,
      requests: readonly Record<string, unknown>[],
    ) => {
      const child = spawn(process.execPath, [mcpEntry, ...args], {
        cwd: repoRoot,
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const responses: RpcResponse[] = [];
      let buf = "";
      const stderrChunks: string[] = [];
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        while (true) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) responses.push(JSON.parse(line) as RpcResponse);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk.toString("utf8"));
      });
      for (const req of requests) {
        child.stdin.write(`${JSON.stringify(req)}\n`);
      }
      child.stdin.end();
      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("close", (code) => resolveExit(code));
      });
      return { exitCode, responses, stderr: stderrChunks.join("") };
    };

    // 1. `--role advisor`: 6 strictly read-only tools + fail-closed rejection on writes & reapOrphans
    const advisorRun = await runSession(["--role", "advisor"], {}, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_status", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "urwork_dispatch", arguments: { branch: "feat/forbidden" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "urwork_ledger_append", arguments: {} } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "urwork_status", arguments: { reapOrphans: true } } },
    ]);
    assert.equal(advisorRun.exitCode, 0);
    assert.equal(
      (advisorRun.responses[0]?.result?.serverInfo as { role: string }).role,
      "advisor",
    );
    const advisorToolNames = (
      advisorRun.responses[1]?.result?.tools as { name: string }[]
    )
      .map((t) => t.name)
      .sort();
    assert.deepEqual(advisorToolNames, [
      "urwork_check_family",
      "urwork_orca_doctor",
      "urwork_roles",
      "urwork_route",
      "urwork_scan",
      "urwork_status",
    ]);
    assert.equal((advisorRun.responses[2]?.result as { isError: boolean }).isError, false);
    assert.equal(advisorRun.responses[3]?.error?.code, -32602);
    assert.equal(advisorRun.responses[4]?.error?.code, -32602);
    assert.equal(advisorRun.responses[5]?.error?.code, -32602);

    // 2. `--role pmo`: 8 scoped tools (6 read-only + ledger_append + forge_pr), blocks dispatch
    const pmoRun = await runSession(["--role=pmo"], {}, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_dispatch", arguments: { branch: "feat/forbidden" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "urwork_cleanup", arguments: { worktree: "/tmp/x" } } },
    ]);
    assert.equal(pmoRun.exitCode, 0);
    assert.equal(
      (pmoRun.responses[0]?.result?.serverInfo as { role: string }).role,
      "pmo",
    );
    const pmoToolNames = (
      pmoRun.responses[1]?.result?.tools as { name: string }[]
    )
      .map((t) => t.name)
      .sort();
    assert.deepEqual(pmoToolNames, [
      "urwork_check_family",
      "urwork_forge_pr",
      "urwork_ledger_append",
      "urwork_orca_doctor",
      "urwork_roles",
      "urwork_route",
      "urwork_scan",
      "urwork_status",
    ]);
    assert.equal(pmoRun.responses[2]?.error?.code, -32602);
    assert.equal(pmoRun.responses[3]?.error?.code, -32602);

    // 3. `URWORK_MCP_ROLE=advisor` env var works when CLI flag is omitted
    const envRun = await runSession([], { URWORK_MCP_ROLE: "advisor" }, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]);
    assert.equal(envRun.exitCode, 0);
    assert.equal(
      (envRun.responses[0]?.result?.serverInfo as { role: string }).role,
      "advisor",
    );
    assert.equal(
      (envRun.responses[1]?.result?.tools as { name: string }[]).length,
      6,
    );

    // 4. Invalid role exits 1 immediately with clear stderr
    const badRoleRun = await runSession(["--role", "superuser"], {}, []);
    assert.equal(badRoleRun.exitCode, 1);
    assert.ok(badRoleRun.stderr.includes("Invalid MCP role"));
  });
});
