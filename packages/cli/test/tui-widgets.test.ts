import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  TuiCancelledError,
  TuiSession,
  truncateVisual,
  visualWidth,
} from "../src/tui-widgets.ts";

interface MockTtyResult {
  readonly input: PassThrough & { isTTY: boolean; setRawMode: (m: boolean) => void };
  readonly output: PassThrough & { isTTY: boolean; columns: number; rows: number };
  readonly rawModes: boolean[];
  readonly getRendered: () => string;
}

function createMockTty(columns = 80, rows = 24): MockTtyResult {
  const rawModes: boolean[] = [];
  const input = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: (m: boolean) => void;
  };
  input.isTTY = true;
  input.setRawMode = (mode: boolean) => {
    rawModes.push(mode);
  };

  const output = new PassThrough() as PassThrough & {
    isTTY: boolean;
    columns: number;
    rows: number;
  };
  output.isTTY = true;
  output.columns = columns;
  output.rows = rows;

  let rendered = "";
  output.on("data", (chunk: Buffer) => {
    rendered += chunk.toString("utf8");
  });

  return {
    input,
    output,
    rawModes,
    getRendered: () => rendered,
  };
}

describe("@urwork/cli zero-dependency TUI widgets", () => {
  it("computes visualWidth and truncates CJK + ANSI strings accurately without mid-escape breaks", () => {
    assert.equal(visualWidth("abc"), 3);
    assert.equal(visualWidth("\x1b[36m中文测试\x1b[0m"), 8);
    assert.equal(visualWidth("a中b文"), 6);

    const truncated = truncateVisual("\x1b[32m超长中文菜单选项描述信息\x1b[0m", 10);
    assert.ok(visualWidth(truncated) <= 10);
    assert.ok(truncated.endsWith("\x1b[0m"));
  });

  it(
    "supports raw-mode TTY select skipping disabled items, custom input validation, and Ctrl+C cancellation",
    { timeout: 10000 },
    async () => {
    const tty = createMockTty(80, 24);
    const session = new TuiSession({ input: tty.input, output: tty.output });

    try {
      const p1 = session.select({
        message: "选择评审模型",
        options: [
          { value: "gemini-4-neon", label: "Gemini 4 Neon", badge: "[google]" },
          {
            value: "claude-sonnet-5-5",
            label: "Claude Sonnet 5.5",
            badge: "[anthropic]",
            disabled: "跨家族冲突",
          },
          { value: "gpt-6-astra", label: "GPT-6-Astra", badge: "[openai]" },
        ],
      });

      setTimeout(() => {
        // Press Down: should skip disabled claude-sonnet-5-5 and land on gpt-6-astra
        tty.input.write("\x1b[B\r");
      }, 15);

      const picked = await p1;
      assert.equal(picked, "gpt-6-astra");
      assert.equal(tty.rawModes[0], true);
      assert.equal(tty.rawModes[tty.rawModes.length - 1], false);

      // Select custom option (4th row: gemini, claude(disabled), gpt-6-astra, custom)
      const pCustom = session.select({
        message: "自定义模型",
        options: [
          { value: "gemini-4-neon", label: "Gemini 4 Neon" },
          { value: "gpt-6-astra", label: "GPT-6-Astra" },
        ],
        allowCustom: {
          label: "自定义输入模型 ID",
          validate: (val) => (val.length < 3 ? "模型 ID 至少 3 位" : undefined),
        },
      });

      setTimeout(() => {
        // Down twice from gemini -> gpt -> custom, then Return
        tty.input.write("\x1b[B\x1b[B\r");
      }, 15);
      setTimeout(() => {
        // Invalid short string triggers validation message, then valid custom model
        tty.input.write("ab\r");
      }, 35);
      setTimeout(() => {
        tty.input.write("deepseek-r1\r");
      }, 55);

      const customPicked = await pCustom;
      assert.equal(customPicked, "deepseek-r1");
      assert.ok(tty.getRendered().includes("模型 ID 至少 3 位"));

      // Cancel via Ctrl+C restores raw mode and throws TuiCancelledError
      const pCancel = session.select({
        message: "按 Ctrl+C 取消",
        options: [{ value: "a", label: "Option A" }],
      });
      setTimeout(() => {
        tty.input.write("\x03");
      }, 15);

      await assert.rejects(pCancel, (err: unknown) => err instanceof TuiCancelledError);
      assert.equal(tty.rawModes[tty.rawModes.length - 1], false);
    } finally {
      session.close();
    }
  });

  it(
    "supports raw-mode TTY confirm toggle and masked password/token entry",
    { timeout: 10000 },
    async () => {
    const tty = createMockTty(80, 24);
    const session = new TuiSession({ input: tty.input, output: tty.output });

    try {
      const pConfirm = session.confirm({
        message: "确认应用模型配置",
        defaultValue: false,
      });
      setTimeout(() => {
        // Toggle from false -> true -> false -> true via right arrow, 'n', 'y', enter
        tty.input.write("\x1b[Cny\r");
      }, 15);
      const confirmed = await pConfirm;
      assert.equal(confirmed, true);

      const pSecret = session.text({
        message: "Gitea Token",
        mask: true,
      });
      setTimeout(() => {
        tty.input.write("tok_abcX\x7f123\r");
      }, 15);
      const secret = await pSecret;
      assert.equal(secret, "tok_abc123");
      assert.equal(tty.getRendered().includes("tok_abc123"), false);
      assert.ok(tty.getRendered().includes("•••"));
    } finally {
      session.close();
    }
  });

  it(
    "supports line-mode fallback with index, exact value, disabled rejection, and validation",
    { timeout: 10000 },
    async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let outText = "";
    output.on("data", (c: Buffer) => {
      outText += c.toString("utf8");
    });

    const session = new TuiSession({ input, output });
    try {
      input.end(
        [
          "", // default (opt-1)
          "2", // disabled value -> rejected
          "opt-2", // disabled exact value -> rejected
          "3", // valid index -> opt-3
          "custom-model-v9", // custom text
        ].join("\n") + "\n",
      );

      const first = await session.select({
        message: "第一步选择",
        options: [
          { value: "opt-1", label: "选项一" },
          { value: "opt-3", label: "选项三" },
        ],
      });
      assert.equal(first, "opt-1");

      const second = await session.select({
        message: "跨家族选择",
        options: [
          { value: "opt-1", label: "选项一" },
          { value: "opt-2", label: "禁用项", disabled: "跨家族冲突" },
          { value: "opt-3", label: "选项三" },
        ],
      });
      assert.equal(second, "opt-3");
      assert.ok(outText.includes("跨家族冲突"));

      const third = await session.select({
        message: "自定义或选择",
        options: [{ value: "opt-1", label: "选项一" }],
        allowCustom: { label: "自定义输入" },
      });
      assert.equal(third, "custom-model-v9");
    } finally {
      session.close();
    }
  });

  it(
    "supports live incremental search in raw-mode TTY select (direct typing, /, Backspace, and Esc clear)",
    { timeout: 10000 },
    async () => {
      const tty = createMockTty(100, 24);
      const session = new TuiSession({ input: tty.input, output: tty.output });
      const catalogOptions = [
        { value: "google-ai-plan/gemini-4-carbon", label: "google-ai-plan/gemini-4-carbon", badge: "[google]" },
        { value: "magpie/asm-litellm/gpt-6-astra@openai", label: "magpie/asm-litellm/gpt-6-astra@openai", badge: "[openai]" },
        { value: "opencode-go/deepseek-v4-pro", label: "opencode-go/deepseek-v4-pro", badge: "[deepseek]" },
        { value: "opencode-go/kimi-k3", label: "opencode-go/kimi-k3", badge: "[moonshot]" },
        { value: "opencode-go/kimi-k3.1-pro", label: "opencode-go/kimi-k3.1-pro", badge: "[moonshot]" },
        { value: "opencode-go/minimax-m4", label: "opencode-go/minimax-m4", badge: "[minimax]" },
      ];

      try {
        // 1. Direct multi-token search + Backspace fix + arrow navigation
        const pSearch = session.select({
          message: "选择 opencode2 模型",
          options: catalogOptions,
        });
        setTimeout(() => {
          // Type "kimx", backspace 'x' -> "kimi" (matches kimi-k3 and kimi-k3.1-pro), press Down -> kimi-k3.1-pro, Enter
          tty.input.write("kimx\x7fi\x1b[B\r");
        }, 15);
        const picked1 = await pSearch;
        assert.equal(picked1, "opencode-go/kimi-k3.1-pro");
        assert.ok(tty.getRendered().includes("匹配"));

        // 2. '/' enters search, Esc (after readline escapeCodeTimeout) clears filter back to full list
        const pSlashEsc = session.select({
          message: "搜索后按 Esc 清空",
          options: catalogOptions,
        });
        setTimeout(() => {
          tty.input.write("/minimax");
        }, 15);
        setTimeout(() => {
          tty.input.write("\x1b");
        }, 35);
        setTimeout(() => {
          tty.input.write("\r");
        }, 600);
        const picked2 = await pSlashEsc;
        assert.equal(picked2, "google-ai-plan/gemini-4-carbon");
      } finally {
        session.close();
      }
    },
  );
});
