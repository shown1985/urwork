import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import {
  loadGlobalConfig,
  loadProjectRegistry,
  type OrcaCommandRunner,
} from "@urwork/runtime";
import { runCliCommand } from "../src/commands.ts";
import { runInitWizard } from "../src/init-tui.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const roleHubDir = resolve(repoRoot, "role-hub");

const mockOrcaRunner: OrcaCommandRunner = async (_bin, args) => {
  const key = args.slice(0, 2).join(" ");
  if (key.startsWith("status")) {
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        ok: true,
        result: {
          runtime: {
            reachable: true,
            appVersion: "1.4.311",
            capabilities: ["bots.project-binding.v1"],
          },
        },
      }),
    };
  }
  if (key === "agent installed") {
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        ok: true,
        result: {
          agents: [
            { id: "antigravity", name: "Antigravity", default: true },
            { id: "claude", name: "Claude", default: false },
            { id: "codex", name: "Codex", default: false },
          ],
        },
      }),
    };
  }
  if (key === "agent models") {
    const agentIdx = args.indexOf("--agent");
    const agent = agentIdx !== -1 ? args[agentIdx + 1] : undefined;
    if (agent === "antigravity") {
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          result: {
            agent: "antigravity",
            origin: "live-session",
            models: [
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                isDefault: true,
                defaultEffort: "high",
                efforts: [
                  { value: "low", label: "Low" },
                  { value: "high", label: "High" },
                ],
              },
              {
                id: "gemini-4-carbon",
                label: "Gemini 4 Carbon",
                efforts: [
                  { value: "medium", label: "Medium" },
                  { value: "high", label: "High" },
                ],
              },
              {
                id: "claude-opus-5-5",
                label: "Claude Opus 5.5",
                efforts: [{ value: "high", label: "High" }],
              },
              {
                id: "claude-sonnet-5-5",
                label: "Claude Sonnet 5.5",
                efforts: [{ value: "medium", label: "Medium" }],
              },
            ],
          },
        }),
      };
    }
    if (agent === "claude") {
      return {
        exitCode: 1,
        stderr: "",
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: "model_catalog_unavailable",
            message: "claude: The provider account is signed out.",
            data: {
              agent: "claude",
              origin: "probe",
              models: [
                {
                  id: "claude-opus-5-5",
                  label: "Claude Opus 5.5",
                  efforts: [{ value: "high", label: "High" }],
                },
                {
                  id: "claude-sonnet-5-5",
                  label: "Claude Sonnet 5.5",
                  efforts: [{ value: "medium", label: "Medium" }],
                },
              ],
            },
          },
        }),
      };
    }
    if (agent === "codex") {
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          result: {
            agent: "codex",
            origin: "live-session",
            models: [
              {
                id: "gpt-6-astra",
                label: "GPT-6-Astra",
                isDefault: true,
                defaultEffort: "medium",
                efforts: [
                  { value: "low", label: "Low" },
                  { value: "medium", label: "Medium" },
                  { value: "high", label: "High" },
                ],
              },
            ],
          },
        }),
      };
    }
    return {
      exitCode: 1,
      stderr: "",
      stdout: JSON.stringify({
        ok: false,
        error: { code: "capability_unsupported", message: "Unsupported" },
      }),
    };
  }
  if (key === "environment list") {
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        ok: true,
        result: {
          environments: [{ id: "env-office", name: "shawn-office" }],
        },
      }),
    };
  }
  if (key === "mcp list") {
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({ ok: true, result: { servers: [] } }),
    };
  }
  if (key === "bot list") {
    const envIdx = args.indexOf("--environment");
    const env = envIdx !== -1 ? args[envIdx + 1] : "local";
    if (env === "shawn-office") {
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [{ id: "b-office", name: "CEO - 贾维斯", agent: "antigravity" }],
          },
        }),
      };
    }
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        ok: true,
        result: {
          bots: [
            {
              id: "b-office",
              name: "CEO - 贾维斯",
              agent: "antigravity",
              server: { name: "shawn-office", on: "shawn-office" },
            },
          ],
        },
      }),
    };
  }
  return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
};

describe("@urwork/cli init TUI wizard & install command", () => {
  it(
    "runs interactive line-mode session enforcing cross-family re-prompt and writes config/registry/secrets/projections",
    { timeout: 10000 },
    async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-tui-line-"));
    const homeDir = resolve(tmpRoot, "home");
    const botsDir = resolve(tmpRoot, "orca-bots");
    const outDir = resolve(tmpRoot, "dist-orca");

    try {
      const input = new PassThrough();
      const output = new PassThrough();
      let rendered = "";
      output.on("data", (chunk: Buffer) => {
        rendered += chunk.toString("utf8");
      });

      const answers = [
        "", // target (orca)
        "", // version (auto)
        "", // env (local)
        "my-advisor",
        "", // advisor agent
        "", // advisor model (claude-opus-5-5)
        "", // advisor effort
        "my-coo",
        "", // coordinator agent
        "", // coordinator model (gemini-4-neon)
        "", // coordinator effort
        "my-pmo",
        "", // pmo agent
        "claude-sonnet-5-5", // allowed! PMO & Advisor can share model family
        "", // pmo effort
        "n", // do NOT enable optional global Lead bot (default)
        "", // builderAgent (antigravity)
        "", // builderModel (claude-sonnet-5-5)
        "", // builderEffort (medium)
        "", // reviewerAgent (antigravity)
        "claude-opus-5-5", // INTENTIONAL same-family violation vs builder claude-sonnet-5-5
        "gemini-4-carbon", // valid cross-family recovery for reviewer
        "", // reviewerEffort (high)
        "n", // do NOT configure optional global default PO model
        "remote", // gitea mode
        "http://127.0.0.1:13000",
        "shown1985",
        "tok-test-123",
        "y", // register project
        "urwork-demo",
        "urwork demo",
        "urwork,治理框架",
        "y", // install to local orca
        "y", // bind MCP
        "n", // apply models
        "y", // final confirm -> lineAlias "save"
      ];

      input.end(`${answers.join("\n")}\n`);

      const res = await runInitWizard({
        repoRoot,
        roleHubDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        outDir,
        orcaBin: "/mock/orca",
        orcaRunner: mockOrcaRunner,
        isInteractive: true,
        input,
        output,
      });

      assert.equal(res.ok, true);
      assert.equal(res.cancelled, false);
      assert.equal(res.projectorId, "orca@1.4");
      assert.ok(rendered.includes("跨家族校验未通过"));
      assert.ok(rendered.includes("本机Bots : [无] (已排除 1 个跨服务器 Bot)"));
      assert.equal(rendered.includes("CEO - 贾维斯"), false);

      const loadedCfg = loadGlobalConfig(homeDir);
      assert.equal(loadedCfg?.bots.advisor.name, "my-advisor");
      assert.equal(loadedCfg?.bots.advisor.model, "claude-opus-5-5");
      assert.equal(loadedCfg?.bots.coordinator.name, "my-coo");
      assert.equal(loadedCfg?.bots.coordinator.model, "gemini-4-neon");
      assert.equal(loadedCfg?.bots.coordinator.enabled, true);
      assert.equal(loadedCfg?.bots.pmo.name, "my-pmo");
      assert.equal(loadedCfg?.bots.pmo.model, "claude-sonnet-5-5");
      assert.equal(loadedCfg?.bots.lead.enabled, false);
      assert.ok(
        rendered.includes(
          "项目 main 主 Agent（不创建全局 Lead Bot；路由指令 urwork route）",
        ),
      );
      assert.equal(loadedCfg?.execution.builderAgent, "antigravity");
      assert.equal(loadedCfg?.execution.builderModel, "claude-sonnet-5-5");
      assert.equal(loadedCfg?.execution.builderEffort, "medium");
      assert.equal(loadedCfg?.execution.reviewerAgent, "antigravity");
      assert.equal(loadedCfg?.execution.reviewerModel, "gemini-4-carbon");
      assert.equal(loadedCfg?.execution.reviewerEffort, "high");
      assert.equal(loadedCfg?.forge.mode, "remote");

      const reg = loadProjectRegistry(resolve(homeDir, "projects.json"));
      assert.equal(reg[0]?.id, "urwork-demo");
      assert.deepEqual(reg[0]?.aliases, ["urwork", "治理框架"]);

      const secretsPath = resolve(homeDir, "secrets.env");
      assert.equal(statSync(secretsPath).mode & 0o777, 0o600);
      assert.ok(
        readFileSync(secretsPath, "utf8").includes("URWORK_GITEA_TOKEN=tok-test-123"),
      );

      assert.equal(existsSync(resolve(outDir, "projection.manifest.json")), true);
      assert.equal(existsSync(resolve(outDir, "project-lead/LEAD.md")), true);
      assert.equal(existsSync(resolve(botsDir, "my-advisor/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "my-advisor/MEMORY.urwork-projected.md")), true);
      assert.equal(existsSync(resolve(botsDir, "my-advisor/AGENTS.md")), false);
      assert.equal(existsSync(resolve(botsDir, "my-coo/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "my-coo/MEMORY.urwork-projected.md")), true);
      assert.equal(existsSync(resolve(botsDir, "my-coo/AGENTS.md")), false);
      assert.equal(existsSync(resolve(botsDir, "my-pmo/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "my-pmo/CLAUDE.md")), false);
      assert.equal(existsSync(resolve(botsDir, "urwork-lead")), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it(
    "drives full raw-mode TTY TUI wizard with arrow keys, live Orca discovery, masked token, and step editing",
    { timeout: 10000 },
    async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-tui-raw-"));
    const homeDir = resolve(tmpRoot, "home");
    const botsDir = resolve(tmpRoot, "orca-bots");
    const outDir = resolve(tmpRoot, "dist-orca");

    try {
      const input = new PassThrough() as PassThrough & {
        isTTY: boolean;
        setRawMode: (mode: boolean) => void;
      };
      input.isTTY = true;
      input.setRawMode = () => {};

      const output = new PassThrough() as PassThrough & {
        isTTY: boolean;
        columns: number;
        rows: number;
      };
      output.isTTY = true;
      output.columns = 100;
      output.rows = 30;

      const stripAnsi = (s: string) => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
      const findPromptEnd = (plain: string, from: number, marker: string): number => {
        const idx = plain.indexOf(marker, from);
        if (idx === -1) return -1;
        const lineStart = plain.lastIndexOf("\n", idx) + 1;
        if (!plain.slice(lineStart, idx).includes("? ")) {
          return findPromptEnd(plain, idx + marker.length, marker);
        }
        return idx + marker.length;
      };

      let rendered = "";
      let plainRendered = "";
      let cursor = 0;
      const waiters: {
        marker: string;
        resolve: () => void;
      }[] = [];

      output.on("data", (chunk: Buffer) => {
        rendered += chunk.toString("utf8");
        plainRendered = stripAnsi(rendered);
        while (waiters.length > 0) {
          const head = waiters[0]!;
          const endPos = findPromptEnd(plainRendered, cursor, head.marker);
          if (endPos === -1) break;
          cursor = endPos;
          waiters.shift()!;
          head.resolve();
        }
      });

      const sendAfter = (marker: string, payload: string) =>
        new Promise<void>((resolveWait) => {
          const endPos = findPromptEnd(plainRendered, cursor, marker);
          if (endPos !== -1) {
            cursor = endPos;
            setTimeout(() => {
              input.write(payload);
              resolveWait();
            }, 5);
            return;
          }
          waiters.push({
            marker,
            resolve: () => {
              setTimeout(() => {
                input.write(payload);
                resolveWait();
              }, 5);
            },
          });
        });

      const wizardPromise = runInitWizard({
        repoRoot,
        roleHubDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        outDir,
        orcaBin: "/mock/orca",
        orcaRunner: mockOrcaRunner,
        isInteractive: true,
        input,
        output,
      });

      const driver = (async () => {
        // Step 1: Host -> orca, auto, pick shawn-office
        await sendAfter("目标执行宿主", "\r");
        await sendAfter("宿主版本策略", "\r");
        await sendAfter("Orca 环境选择器", "\x1b[B\r");

        // Step 2: Advisor
        await sendAfter("ADVISOR / CEO（幕僚） Bot 名称", "raw-advisor\r");
        await sendAfter("ADVISOR / CEO（幕僚） Agent CLI", "\r");
        await sendAfter("ADVISOR / CEO（幕僚） 模型", "\r");
        await sendAfter("ADVISOR / CEO（幕僚） 推理强度", "\r");

        // Step 2: Coordinator (COO)
        await sendAfter("COORDINATOR / COO（任务分派官） Bot 名称", "raw-coo\r");
        await sendAfter("COORDINATOR / COO（任务分派官） Agent CLI", "\r");
        await sendAfter("COORDINATOR / COO（任务分派官） 模型", "\r");
        await sendAfter("COORDINATOR / COO（任务分派官） 推理强度", "\r");

        // Step 2: PMO -> freely picks claude -> claude-sonnet-5-5 (same family as Advisor!)
        await sendAfter("PMO（审计官） Bot 名称", "raw-pmo\r");
        await sendAfter("PMO（审计官） Agent CLI", "\x1b[B\r");
        await sendAfter("PMO（审计官） 模型", "\x1b[B\r");
        await sendAfter("PMO（审计官） 推理强度", "\r");

        // Step 2: Optional global Lead -> toggle default false -> true, then configure codex/gpt-6-astra
        await sendAfter("是否额外启用可选的全局 Lead Bot", "\x1b[D\r");
        await sendAfter("LEAD（全局统筹） Bot 名称", "raw-lead\r");
        await sendAfter("LEAD（全局统筹） Agent CLI", "\x1b[B\x1b[B\r");
        await sendAfter("LEAD（全局统筹） 模型", "\r");
        await sendAfter("LEAD（全局统筹） 推理强度", "\r");

        // Step 3: Builder (claude CLI -> claude-sonnet-5-5 -> medium)
        // Reviewer: pick claude CLI first (all anthropic -> triggers reselect option), then switch to codex -> gpt-6-astra -> high
        await sendAfter("Builder Agent CLI", "\x1b[B\r");
        await sendAfter("Builder 主力编码模型", "\x1b[B\r");
        await sendAfter("Builder 推理强度", "\r");
        await sendAfter("Adversarial Reviewer Agent CLI", "\x1b[B\r");
        await sendAfter("Adversarial Reviewer 盲审模型", "\r");
        await sendAfter("Adversarial Reviewer Agent CLI", "\x1b[B\r");
        await sendAfter("Adversarial Reviewer 盲审模型", "\r");
        await sendAfter("Adversarial Reviewer 推理强度", "\x1b[B\r");
        await sendAfter("是否单独配置全局默认 PO 模型", "\r");

        // Step 4: Forge -> remote, URL, default owner, masked token
        await sendAfter("Gitea 运行模式", "\x1b[B\r");
        await sendAfter("Gitea URL", "http://127.0.0.1:13000\r");
        await sendAfter("Gitea Owner", "\r");
        await sendAfter("Gitea API Token", "tok_raw_masked_99\r");

        // Step 5: Project + install
        await sendAfter("将当前仓库登记到全局", "\r");
        await sendAfter("项目 ID", "tui-proj\r");
        await sendAfter("项目名称", "TUI Project\r");
        await sendAfter("口语别名", "tui,向导\r");
        await sendAfter("立即编译版本化投影并安装到本机 Orca", "\r");
        await sendAfter("自动绑定 urwork MCP 工具", "\r");
        await sendAfter("同步更新其模型与推理强度", "\r");

        // Step 6: Edit Step 1 (switch version auto -> 1.4), then save
        await sendAfter("下一步操作", "\x1b[B\r");
        await sendAfter("选择要修改的配置步骤", "\r");
        await sendAfter("目标执行宿主", "\r");
        await sendAfter("宿主版本策略", "\x1b[B\r");
        await sendAfter("Orca 环境选择器", "\r");
        await sendAfter("下一步操作", "\r");
      })();

      const [res] = await Promise.all([wizardPromise, driver]);
      assert.equal(res.ok, true);
      assert.equal(res.cancelled, false);
      assert.equal(res.config?.host.version, "1.4");
      assert.equal(res.config?.host.environment, "shawn-office");
      assert.equal(res.config?.bots.advisor.name, "raw-advisor");
      assert.equal(res.config?.bots.advisor.model, "claude-opus-5-5");
      assert.equal(res.config?.bots.coordinator.name, "raw-coo");
      assert.equal(res.config?.bots.coordinator.model, "gemini-4-neon");
      assert.equal(res.config?.bots.coordinator.enabled, true);
      assert.equal(res.config?.bots.lead.agent, "codex");
      assert.equal(res.config?.bots.lead.model, "gpt-6-astra");
      assert.equal(res.config?.bots.pmo.agent, "claude");
      assert.equal(res.config?.bots.pmo.model, "claude-sonnet-5-5");
      assert.equal(res.config?.execution.builderAgent, "claude");
      assert.equal(res.config?.execution.builderModel, "claude-sonnet-5-5");
      assert.equal(res.config?.execution.builderEffort, "medium");
      assert.equal(res.config?.execution.reviewerAgent, "codex");
      assert.equal(res.config?.execution.reviewerModel, "gpt-6-astra");
      assert.equal(res.config?.execution.reviewerEffort, "high");
      assert.equal(res.config?.forge.mode, "remote");

      const builderDryLogs: string[] = [];
      const builderDryExit = await runCliCommand(
        ["dispatch", "--dry-run", "--home", homeDir, "--role", "software-builder"],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => builderDryLogs.push(l),
          stderr: (l) => builderDryLogs.push(l),
        },
      );
      assert.equal(builderDryExit, 0);
      const builderDry = JSON.parse(builderDryLogs.join("\n")) as {
        agent: string;
        model: string;
        effort: string;
      };
      assert.equal(builderDry.agent, "claude");
      assert.equal(builderDry.model, "claude-sonnet-5-5");
      assert.equal(builderDry.effort, "medium");

      const reviewerDryLogs: string[] = [];
      const reviewerDryExit = await runCliCommand(
        [
          "dispatch",
          "--dry-run",
          "--home",
          homeDir,
          "--role",
          "adversarial-reviewer",
          "--author-model",
          "claude-sonnet-5-5",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => reviewerDryLogs.push(l),
          stderr: (l) => reviewerDryLogs.push(l),
        },
      );
      assert.equal(reviewerDryExit, 0);
      const reviewerDry = JSON.parse(reviewerDryLogs.join("\n")) as {
        agent: string;
        model: string;
        effort: string;
      };
      assert.equal(reviewerDry.agent, "codex");
      assert.equal(reviewerDry.model, "gpt-6-astra");
      assert.equal(reviewerDry.effort, "high");
      assert.ok(rendered.includes("shawn-office已有 Bot: CEO - 贾维斯"));
      assert.equal(rendered.includes("tok_raw_masked_99"), false);
      assert.ok(
        readFileSync(resolve(homeDir, "secrets.env"), "utf8").includes(
          "URWORK_GITEA_TOKEN=tok_raw_masked_99",
        ),
      );
      assert.equal(existsSync(resolve(botsDir, "raw-advisor/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "raw-advisor/AGENTS.md")), false);
      assert.equal(existsSync(resolve(botsDir, "raw-coo/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "raw-coo/AGENTS.md")), false);
      assert.equal(existsSync(resolve(botsDir, "raw-lead/SOUL.md")), true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("supports --yes non-interactive init, tui/config aliases, rejects cross-family violations, and runs install --dry-run", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-init-yes-"));
    const homeDir = resolve(tmpRoot, "home");
    const botsDir = resolve(tmpRoot, "orca-bots");
    const outDir = resolve(tmpRoot, "dist-orca");

    try {
      const badLogs: string[] = [];
      const badExit = await runCliCommand(
        [
          "init",
          "--yes",
          "--no-start-gitea",
          "--home",
          homeDir,
          "--builder-model",
          "claude-opus-5-5",
          "--reviewer-model",
          "claude-sonnet-5-5",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => badLogs.push(l),
          stderr: (l) => badLogs.push(l),
        },
      );
      assert.equal(badExit, 1);

      const okLogs: string[] = [];
      const okExit = await runCliCommand(
        [
          "tui",
          "--yes",
          "--no-start-gitea",
          "--home",
          homeDir,
          "--advisor-model",
          "claude-opus-5-5",
          "--pmo-model",
          "claude-sonnet-5-5",
          "--bots-dir",
          botsDir,
          "--out",
          outDir,
          "--install-orca",
          "--no-bind-mcp",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => okLogs.push(l),
          stderr: (l) => okLogs.push(l),
        },
      );
      assert.equal(okExit, 0);
      assert.equal(existsSync(resolve(homeDir, "config.json")), true);
      assert.equal(existsSync(resolve(botsDir, "CEO/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "COO/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "COO/MEMORY.urwork-projected.md")), true);
      assert.equal(existsSync(resolve(botsDir, "COO/AGENTS.md")), false);
      assert.equal(existsSync(resolve(botsDir, "PMO/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "CEO/AGENTS.md")), false);
      assert.equal(existsSync(resolve(botsDir, "urwork-lead/SOUL.md")), false);

      // Verify --coordinator-* overrides and --disable-coordinator-bot flag
      const coordCustomHome = resolve(tmpRoot, "coord-custom-home");
      const coordCustomBots = resolve(tmpRoot, "coord-custom-bots");
      const coordCustomOut = resolve(tmpRoot, "coord-custom-out");
      const coordCustomExit = await runCliCommand(
        [
          "init",
          "--yes",
          "--no-start-gitea",
          "--home",
          coordCustomHome,
          "--bots-dir",
          coordCustomBots,
          "--out",
          coordCustomOut,
          "--coordinator-name",
          "OpsCOO",
          "--coordinator-agent",
          "codex",
          "--coordinator-model",
          "gpt-6-astra",
          "--coordinator-effort",
          "medium",
          "--po-agent",
          "antigravity",
          "--po-model",
          "gemini-4-neon",
          "--po-effort",
          "high",
          "--install-orca",
          "--no-bind-mcp",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: () => {},
          stderr: () => {},
        },
      );
      assert.equal(coordCustomExit, 0);
      const customCoordCfg = loadGlobalConfig(coordCustomHome);
      assert.equal(customCoordCfg?.bots.coordinator.name, "OpsCOO");
      assert.equal(customCoordCfg?.bots.coordinator.agent, "codex");
      assert.equal(customCoordCfg?.bots.coordinator.model, "gpt-6-astra");
      assert.equal(customCoordCfg?.bots.coordinator.effort, "medium");
      assert.equal(customCoordCfg?.bots.coordinator.enabled, true);
      assert.equal(customCoordCfg?.execution.poAgent, "antigravity");
      assert.equal(customCoordCfg?.execution.poModel, "gemini-4-neon");
      assert.equal(customCoordCfg?.execution.poEffort, "high");
      assert.equal(existsSync(resolve(coordCustomBots, "OpsCOO/SOUL.md")), true);

      const coordDisableHome = resolve(tmpRoot, "coord-disable-home");
      const coordDisableBots = resolve(tmpRoot, "coord-disable-bots");
      const coordDisableOut = resolve(tmpRoot, "coord-disable-out");
      const coordDisableExit = await runCliCommand(
        [
          "init",
          "--yes",
          "--no-start-gitea",
          "--disable-coordinator-bot",
          "--home",
          coordDisableHome,
          "--bots-dir",
          coordDisableBots,
          "--out",
          coordDisableOut,
          "--install-orca",
          "--no-bind-mcp",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: () => {},
          stderr: () => {},
        },
      );
      assert.equal(coordDisableExit, 0);
      assert.equal(loadGlobalConfig(coordDisableHome)?.bots.coordinator.enabled, false);
      assert.equal(existsSync(resolve(coordDisableBots, "COO")), false);
      assert.equal(existsSync(resolve(coordDisableBots, "CEO/SOUL.md")), true);
      assert.equal(existsSync(resolve(coordDisableBots, "PMO/SOUL.md")), true);
      assert.equal(
        readFileSync(resolve(coordDisableOut, "orca-setup-commands.txt"), "utf8").includes(
          "--role coordinator",
        ),
        false,
      );

      // Explicit `--enable-lead-bot` enables legacy Lead bot installation
      const leadEnableLogs: string[] = [];
      const leadEnableExit = await runCliCommand(
        [
          "init",
          "--yes",
          "--no-start-gitea",
          "--enable-lead-bot",
          "--home",
          homeDir,
          "--bots-dir",
          botsDir,
          "--out",
          outDir,
          "--install-orca",
          "--no-bind-mcp",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => leadEnableLogs.push(l),
          stderr: (l) => leadEnableLogs.push(l),
        },
      );
      assert.equal(leadEnableExit, 0);
      assert.equal(existsSync(resolve(botsDir, "urwork-lead/SOUL.md")), true);

      const cfgDryLogs: string[] = [];
      const cfgDryExit = await runCliCommand(
        [
          "config",
          "--yes",
          "--dry-run",
          "--home",
          homeDir,
          "--out",
          resolve(tmpRoot, "cfg-dry"),
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => cfgDryLogs.push(l),
          stderr: (l) => cfgDryLogs.push(l),
        },
      );
      assert.equal(cfgDryExit, 0);
      assert.equal(JSON.parse(cfgDryLogs.join("\n")).dryRun, true);

      const installLogs: string[] = [];
      const dryInstallExit = await runCliCommand(
        [
          "install",
          "--target",
          "orca",
          "--home",
          homeDir,
          "--bots-dir",
          resolve(tmpRoot, "dry-bots"),
          "--out",
          resolve(tmpRoot, "dry-out"),
          "--dry-run",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => installLogs.push(l),
          stderr: (l) => installLogs.push(l),
        },
      );
      assert.equal(dryInstallExit, 0);
      const parsed = JSON.parse(installLogs.join("\n")) as {
        ok: boolean;
        dryRun: boolean;
        bots: unknown[];
      };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.bots.length, 4);
      assert.equal(existsSync(resolve(tmpRoot, "dry-bots")), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("auto-provisions built-in local-docker Gitea (urwork/urwork + 7 role keys) and routes issue/PR/review by role Principal without --token flags", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-tui-builtin-gitea-"));
    const homeDir = resolve(tmpRoot, "home");
    const outDir = resolve(tmpRoot, "dist-orca");
    const fakeRepo = resolve(tmpRoot, "biz-repo");
    mkdirSync(resolve(fakeRepo, "infra/gitea"), { recursive: true });
    writeFileSync(resolve(fakeRepo, "infra/gitea/docker-compose.yml"), "services: {}\n", "utf8");
    writeFileSync(resolve(fakeRepo, "AGENTS.md"), "# Charter\n", "utf8");

    const tokenToUser = new Map<string, string>();
    const requestPrincipals: { path: string; user: string }[] = [];

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        const url = req.url ?? "";
        const auth = req.headers.authorization ?? "";
        const tok = auth.startsWith("token ") ? auth.slice(6).trim() : "";
        const authedUser = tokenToUser.get(tok) ?? "anonymous";

        if (url === "/api/v1/version") {
          res.end(JSON.stringify({ version: "1.22.6" }));
          return;
        }
        if (url === "/api/v1/user") {
          res.end(JSON.stringify({ login: authedUser, is_admin: authedUser === "urwork" }));
          return;
        }
        const tokMatch = url.match(/^\/api\/v1\/users\/([^/]+)\/tokens$/);
        if (tokMatch?.[1]) {
          if (req.method === "GET") {
            res.end(JSON.stringify([]));
            return;
          }
          const username = decodeURIComponent(tokMatch[1]);
          const sha1 = `auto_${username}_key`;
          tokenToUser.set(sha1, username);
          res.end(JSON.stringify({ id: 1, sha1 }));
          return;
        }
        if (url.startsWith("/api/v1/repos/urwork/biz-repo/collaborators/")) {
          res.statusCode = 204;
          res.end();
          return;
        }
        if (url === "/api/v1/repos/urwork/biz-repo" && req.method === "GET") {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: "not found" }));
          return;
        }
        if (url === "/api/v1/user/repos" && req.method === "POST") {
          res.end(
            JSON.stringify({
              name: "biz-repo",
              html_url: "http://localhost:13000/urwork/biz-repo",
              clone_url: "http://localhost:13000/urwork/biz-repo.git",
              owner: { login: "urwork" },
            }),
          );
          return;
        }
        if (url.includes("/labels")) {
          if (req.method === "GET") {
            res.end(JSON.stringify([{ id: 1, name: "track:1" }]));
            return;
          }
          res.end(JSON.stringify({ id: 2, name: "created" }));
          return;
        }
        if (url.includes("/milestones")) {
          if (req.method === "GET") {
            res.end(JSON.stringify([{ id: 1, title: "Release v0.1 (Active)" }]));
            return;
          }
          res.end(JSON.stringify({ id: 2, title: "Future" }));
          return;
        }
        if (url.endsWith("/issues") && req.method === "POST") {
          requestPrincipals.push({ path: "/issues", user: authedUser });
          res.end(JSON.stringify({ id: 11, number: 1, html_url: "http://localhost:13000/urwork/biz-repo/issues/1" }));
          return;
        }
        if (url.endsWith("/pulls") && req.method === "POST") {
          requestPrincipals.push({ path: "/pulls", user: authedUser });
          res.end(JSON.stringify({ id: 22, number: 2, html_url: "http://localhost:13000/urwork/biz-repo/pulls/2" }));
          return;
        }
        if (url.includes("/reviews") && req.method === "POST") {
          requestPrincipals.push({ path: "/reviews", user: authedUser });
          res.end(JSON.stringify({ id: 33 }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const mockUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const wiz = await runInitWizard({
        repoRoot: fakeRepo,
        roleHubDir,
        urworkHome: homeDir,
        outDir,
        yes: true,
        orcaBin: "/mock/orca",
        orcaRunner: mockOrcaRunner,
        giteaRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        overrides: {
          giteaMode: "local-docker",
          giteaUrl: mockUrl,
          projectId: "biz-repo",
        },
      });
      assert.equal(wiz.ok, true);
      assert.equal(wiz.config?.forge.adminUser, "urwork");
      assert.equal(wiz.config?.forge.owner, "urwork");
      assert.equal(wiz.builtinGitea?.adminUser, "urwork");
      assert.equal(wiz.builtinGitea?.rolePrincipals.length, 7);

      // Run forge issue / pr / review WITHOUT --url, --owner, or --token (all resolved from config + secrets.env)
      const runSub = async (argv: readonly string[]) => {
        const lines: string[] = [];
        const code = await runCliCommand(argv, {
          repoRoot: fakeRepo,
          roleHubDir,
          stdout: (l) => lines.push(l),
          stderr: (l) => lines.push(l),
        });
        return { code, text: lines.join("\n") };
      };

      const iss = await runSub([
        "forge",
        "issue",
        "--home",
        homeDir,
        "--repo",
        "biz-repo",
        "--title",
        "Auto-routed issue",
      ]);
      assert.equal(iss.code, 0, iss.text);

      const poIss = await runSub([
        "forge",
        "issue",
        "--home",
        homeDir,
        "--repo",
        "biz-repo",
        "--role",
        "po",
        "--title",
        "PO Backlog Story",
      ]);
      assert.equal(poIss.code, 0, poIss.text);

      const pr = await runSub([
        "forge",
        "pr",
        "--home",
        homeDir,
        "--repo",
        "biz-repo",
        "--source",
        "feat/auto",
        "--target",
        "main",
        "--title",
        "feat: auto",
      ]);
      assert.equal(pr.code, 0, pr.text);

      const rev = await runSub([
        "forge",
        "review",
        "--home",
        homeDir,
        "--repo",
        "biz-repo",
        "--pr",
        "2",
        "--verdict",
        "PASS",
        "--body",
        "VERDICT: PASS",
        "--author-model",
        "claude-sonnet-5-5",
        "--reviewer-model",
        "gemini-4-carbon",
      ]);
      assert.equal(rev.code, 0, rev.text);

      assert.deepEqual(requestPrincipals, [
        { path: "/issues", user: "urwork-lead" },
        { path: "/issues", user: "urwork-po" },
        { path: "/pulls", user: "urwork-builder" },
        { path: "/reviews", user: "urwork-reviewer" },
      ]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
