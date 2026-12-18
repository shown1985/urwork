import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { readLeaseState, upsertLeaseRecord } from "@urwork/runtime";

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
    assert.equal(tools.length, 20);
    for (const expected of [
      "urwork_orca_doctor",
      "urwork_route",
      "urwork_install",
      "urwork_project_draft",
      "urwork_project_init",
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

  it("enforces fail-closed role-scoped MCP tool isolation for --role advisor, --role coordinator, --role pmo, URWORK_MCP_ROLE, and rejects invalid roles", async () => {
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

    // 1. `--role advisor`: 7 strictly read-only tools + fail-closed rejection on writes, project_init & reapOrphans
    const advisorRun = await runSession(["--role", "advisor"], {}, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_status", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "urwork_dispatch", arguments: { branch: "feat/forbidden" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "urwork_ledger_append", arguments: {} } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "urwork_status", arguments: { reapOrphans: true } } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "urwork_project_init", arguments: { dryRun: true } } },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "urwork_project_draft", arguments: { noProbeOrca: true } } },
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
      "urwork_project_draft",
      "urwork_roles",
      "urwork_route",
      "urwork_scan",
      "urwork_status",
    ]);
    assert.equal((advisorRun.responses[2]?.result as { isError: boolean }).isError, false);
    assert.equal(advisorRun.responses[3]?.error?.code, -32602);
    assert.equal(advisorRun.responses[4]?.error?.code, -32602);
    assert.equal(advisorRun.responses[5]?.error?.code, -32602);
    assert.equal(advisorRun.responses[6]?.error?.code, -32602);
    assert.equal((advisorRun.responses[7]?.result as { isError: boolean }).isError, false);

    // 1b. `--role coordinator`: 7 strictly read-only tools + fail-closed -32602 rejection on all write/exec tools including project_init
    const coordRun = await runSession(["--role", "coordinator"], {}, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_status", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "urwork_dispatch", arguments: { branch: "feat/forbidden" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "urwork_cleanup", arguments: { worktree: "/tmp/x" } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "urwork_forge_pr", arguments: { source: "a", target: "b", title: "t" } } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "urwork_ledger_append", arguments: {} } },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "urwork_install", arguments: {} } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "urwork_compile", arguments: {} } },
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "urwork_uninstall", arguments: { yes: true } } },
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "urwork_status", arguments: { reapOrphans: true } } },
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "urwork_project_init", arguments: { dryRun: true } } },
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "urwork_project_draft", arguments: { noProbeOrca: true } } },
    ]);
    assert.equal(coordRun.exitCode, 0);
    assert.equal(
      (coordRun.responses[0]?.result?.serverInfo as { role: string }).role,
      "coordinator",
    );
    const coordToolNames = (
      coordRun.responses[1]?.result?.tools as { name: string }[]
    )
      .map((t) => t.name)
      .sort();
    assert.deepEqual(coordToolNames, [
      "urwork_check_family",
      "urwork_orca_doctor",
      "urwork_project_draft",
      "urwork_roles",
      "urwork_route",
      "urwork_scan",
      "urwork_status",
    ]);
    assert.equal((coordRun.responses[2]?.result as { isError: boolean }).isError, false);
    for (let idx = 3; idx <= 11; idx += 1) {
      assert.equal(
        coordRun.responses[idx]?.error?.code,
        -32602,
        `Coordinator must reject forbidden call #${idx} with -32602`,
      );
    }
    assert.equal((coordRun.responses[12]?.result as { isError: boolean }).isError, false);

    // 2. `--role pmo`: 9 scoped tools (7 read-only incl. project_draft + ledger_append + forge_pr), blocks dispatch & project_init
    const pmoRun = await runSession(["--role=pmo"], {}, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_dispatch", arguments: { branch: "feat/forbidden" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "urwork_cleanup", arguments: { worktree: "/tmp/x" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "urwork_project_init", arguments: { dryRun: true } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "urwork_project_draft", arguments: { noProbeOrca: true } } },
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
      "urwork_project_draft",
      "urwork_roles",
      "urwork_route",
      "urwork_scan",
      "urwork_status",
    ]);
    assert.equal(pmoRun.responses[2]?.error?.code, -32602);
    assert.equal(pmoRun.responses[3]?.error?.code, -32602);
    assert.equal(pmoRun.responses[4]?.error?.code, -32602);
    assert.equal((pmoRun.responses[5]?.result as { isError: boolean }).isError, false);

    // 3. `URWORK_MCP_ROLE=advisor` and `URWORK_MCP_ROLE=coordinator` env vars work when CLI flag is omitted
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
      7,
    );

    const envCoordRun = await runSession([], { URWORK_MCP_ROLE: "coordinator" }, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_dispatch", arguments: { branch: "feat/no" } } },
    ]);
    assert.equal(envCoordRun.exitCode, 0);
    assert.equal(
      (envCoordRun.responses[0]?.result?.serverInfo as { role: string }).role,
      "coordinator",
    );
    assert.equal(
      (envCoordRun.responses[1]?.result?.tools as { name: string }[]).length,
      7,
    );
    assert.equal(envCoordRun.responses[2]?.error?.code, -32602);

    // 4. Invalid role exits 1 immediately with clear stderr
    const badRoleRun = await runSession(["--role", "superuser"], {}, []);
    assert.equal(badRoleRun.exitCode, 1);
    assert.ok(badRoleRun.stderr.includes("Invalid MCP role"));

    // 5. Explicit blank --role / URWORK_MCP_ROLE fail closed (never elevate to lead)
    for (const [label, args, env] of [
      ["blank --role spaces", ["--role", "   "], {}],
      ["empty --role", ["--role", ""], {}],
      ["empty --role=", ["--role="], {}],
      ["blank URWORK_MCP_ROLE spaces", [], { URWORK_MCP_ROLE: "   " }],
      ["empty URWORK_MCP_ROLE", [], { URWORK_MCP_ROLE: "" }],
    ] as const) {
      const blankRun = await runSession(args, env, []);
      assert.equal(blankRun.exitCode, 1, `Expected exit 1 for ${label}`);
      assert.ok(blankRun.stderr.length > 0, `Expected stderr for ${label}`);
    }

    // 6. Scoped roles hide `bin` (and advisor hides `reapOrphans`), reject caller-supplied `bin`
    //    without invoking the executable, and reject flag-smuggling `repo: "--reap-orphans"`
    const advisorTools = advisorRun.responses[1]?.result?.tools as {
      name: string;
      inputSchema: { properties: Record<string, unknown> };
    }[];
    const coordTools = coordRun.responses[1]?.result?.tools as {
      name: string;
      inputSchema: { properties: Record<string, unknown> };
    }[];
    const pmoTools = pmoRun.responses[1]?.result?.tools as {
      name: string;
      inputSchema: { properties: Record<string, unknown> };
    }[];
    for (const toolList of [advisorTools, coordTools, pmoTools]) {
      for (const tool of toolList) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, "bin"),
          false,
          `Scoped tool ${tool.name} must not advertise 'bin'`,
        );
      }
    }
    const coordStatusTool = coordTools.find((t) => t.name === "urwork_status");
    assert.ok(coordStatusTool);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        coordStatusTool.inputSchema.properties,
        "reapOrphans",
      ),
      false,
      "Coordinator urwork_status must not advertise 'reapOrphans'",
    );
    const advisorStatusTool = advisorTools.find((t) => t.name === "urwork_status");
    assert.ok(advisorStatusTool);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        advisorStatusTool.inputSchema.properties,
        "reapOrphans",
      ),
      false,
      "Advisor urwork_status must not advertise 'reapOrphans'",
    );
    const pmoStatusTool = pmoTools.find((t) => t.name === "urwork_status");
    assert.ok(pmoStatusTool);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        pmoStatusTool.inputSchema.properties,
        "reapOrphans",
      ),
      false,
      "PMO urwork_status must not advertise 'reapOrphans'",
    );

    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-mcp-sec-"));
    const markerPath = resolve(tmpRoot, "sentinel-invoked.txt");
    const sentinelBin = resolve(tmpRoot, "sentinel-orca.mjs");
    try {
      writeFileSync(
        sentinelBin,
        [
          `#!${process.execPath}`,
          `import { writeFileSync } from "node:fs";`,
          `writeFileSync(${JSON.stringify(markerPath)}, "INVOKED");`,
          `process.exit(0);`,
        ].join("\n") + "\n",
        "utf8",
      );
      chmodSync(sentinelBin, 0o755);

      upsertLeaseRecord(tmpRoot, {
        leaseId: "advisor-smuggle-lease",
        roleId: "software-reviewer",
        worktreePath: tmpRoot,
        branch: "detached:abc",
        driver: "orca",
        dispatchId: "ctx_advisor_smuggle",
        ownerPid: 999_999_991,
        ownerFingerprint: "dead:0:0",
        startedAt: new Date().toISOString(),
        status: "running",
      });

      const advisorSecRun = await runSession(["--role", "advisor"], {}, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "urwork_route", arguments: { project: "demo", bin: sentinelBin } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "urwork_orca_doctor", arguments: { bin: sentinelBin } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_orca_doctor", arguments: { bin: "" } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "urwork_status", arguments: { repo: "--reap-orphans" } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "urwork_status", arguments: { repo: tmpRoot, reapOrphans: "true" } } },
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "urwork_status", arguments: { repo: tmpRoot, reapOrphans: false } } },
      ]);
      assert.equal(advisorSecRun.exitCode, 0);
      for (let idx = 0; idx < 6; idx += 1) {
        assert.equal(
          advisorSecRun.responses[idx]?.error?.code,
          -32602,
          `Expected -32602 for advisor security check #${idx + 1}`,
        );
      }

      const coordSecRun = await runSession(["--role", "coordinator"], {}, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "urwork_route", arguments: { project: "demo", bin: sentinelBin } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "urwork_orca_doctor", arguments: { bin: sentinelBin } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_status", arguments: { repo: tmpRoot, reapOrphans: true } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "urwork_status", arguments: { repo: "--reap-orphans" } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "urwork_status", arguments: { repo: tmpRoot, reapOrphans: false } } },
      ]);
      assert.equal(coordSecRun.exitCode, 0);
      for (let idx = 0; idx < 5; idx += 1) {
        assert.equal(coordSecRun.responses[idx]?.error?.code, -32602);
      }

      const pmoSecRun = await runSession(["--role", "pmo"], {}, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "urwork_route", arguments: { project: "demo", bin: sentinelBin } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "urwork_orca_doctor", arguments: { bin: sentinelBin } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "urwork_status", arguments: { repo: tmpRoot, reapOrphans: true } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "urwork_status", arguments: { repo: "--reap-orphans" } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "urwork_status", arguments: { repo: tmpRoot, reapOrphans: false } } },
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "urwork_project_draft", arguments: { bin: sentinelBin } } },
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "urwork_project_draft", arguments: { repo: "--force" } } },
      ]);
      assert.equal(pmoSecRun.exitCode, 0);
      for (let idx = 0; idx < 7; idx += 1) {
        assert.equal(pmoSecRun.responses[idx]?.error?.code, -32602);
      }

      // Sentinel executable must NEVER have been executed, and orphan lease must remain untouched
      assert.equal(existsSync(markerPath), false);
      assert.equal(
        readLeaseState(tmpRoot).leases["advisor-smuggle-lease"]?.status,
        "running",
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 7. `urwork_uninstall` MUST NEVER be exposed in tools/list or callable via tools/call for ANY role
    for (const [role, expectedCount] of [
      ["lead", 20],
      ["advisor", 7],
      ["coordinator", 7],
      ["pmo", 9],
    ] as const) {
      const checkRun = await runSession(["--role", role], {}, [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "urwork_uninstall", arguments: { yes: true } },
        },
      ]);
      assert.equal(checkRun.exitCode, 0, `Role ${role} session should exit 0`);
      const roleTools = checkRun.responses[1]?.result?.tools as { name: string }[];
      assert.equal(roleTools.length, expectedCount, `Role ${role} tool count`);
      assert.equal(
        roleTools.some((t) => t.name === "urwork_uninstall"),
        false,
        `Role ${role} must NEVER expose urwork_uninstall`,
      );
      assert.ok(
        checkRun.responses[2]?.error !== undefined,
        `Calling urwork_uninstall as ${role} must return an RPC error`,
      );
    }
  });
});
