import { createInterface, emitKeypressEvents } from "node:readline";

export class TuiCancelledError extends Error {
  constructor(message = "TUI session cancelled by user") {
    super(message);
    this.name = "TuiCancelledError";
  }
}

export interface TuiStyle {
  readonly bold: (text: string) => string;
  readonly cyan: (text: string) => string;
  readonly green: (text: string) => string;
  readonly yellow: (text: string) => string;
  readonly red: (text: string) => string;
  readonly dim: (text: string) => string;
}

export interface TuiSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
  readonly badge?: string;
  readonly disabled?: string;
}

export interface TuiSelectCustomConfig {
  readonly label: string;
  readonly prompt?: string;
  readonly defaultValue?: string;
  readonly validate?: (value: string) => string | undefined;
}

export interface TuiSelectOptions<T extends string = string> {
  readonly message: string;
  readonly options: readonly TuiSelectOption<T>[];
  readonly initialValue?: T;
  readonly pageSize?: number;
  readonly searchable?: boolean;
  readonly allowCustom?: TuiSelectCustomConfig;
  readonly lineAliases?: Readonly<Record<string, T>>;
}

export interface TuiConfirmOptions {
  readonly message: string;
  readonly defaultValue: boolean;
}

export interface TuiTextOptions {
  readonly message: string;
  readonly defaultValue?: string;
  readonly hint?: string;
  readonly mask?: boolean;
  readonly preserveWhitespace?: boolean;
  readonly validate?: (value: string) => string | undefined;
}

interface ReadlineKey {
  readonly sequence?: string;
  readonly name?: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
}

interface TtyStreamLike {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
  setRawMode?: (mode: boolean) => void;
}

interface LinePrompter {
  question(prompt: string): Promise<string>;
  close(): void;
}

const ANSI_REGEX = /\x1b\[[0-9;]*[a-zA-Z]/g;
const CUSTOM_SENTINEL = "__urwork_tui_custom__";

function isWideCodePoint(cp: number): boolean {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

/**
 * Strips ANSI SGR escapes and computes display column width (CJK/fullwidth = 2).
 */
export function visualWidth(text: string): number {
  const plain = text.replaceAll(ANSI_REGEX, "");
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) continue;
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

/**
 * Truncates text (preserving leading ANSI color codes safely) so its rendered column
 * width never exceeds `maxCols`, preventing multi-line terminal wrap corruption.
 */
export function truncateVisual(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (visualWidth(text) <= maxCols) return text;

  const limit = Math.max(1, maxCols - 1);
  let width = 0;
  let result = "";
  let hasAnsi = false;
  let i = 0;

  while (i < text.length) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      const m = /^\x1b\[[0-9;]*[a-zA-Z]/.exec(text.slice(i));
      if (m) {
        result += m[0];
        hasAnsi = true;
        i += m[0].length;
        continue;
      }
    }

    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const charWidth = cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) ? 0 : isWideCodePoint(cp) ? 2 : 1;

    if (width + charWidth > limit) {
      result += "…";
      if (hasAnsi) result += "\x1b[0m";
      return result;
    }

    result += ch;
    width += charWidth;
    i += ch.length;
  }

  return hasAnsi ? `${result}\x1b[0m` : result;
}

export function createTuiStyle(stream: NodeJS.WritableStream): TuiStyle {
  const tty = Boolean((stream as TtyStreamLike).isTTY);
  const useColor = tty && !process.env.NO_COLOR;
  const wrap = (code: string, text: string) =>
    useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    bold: (t) => wrap("1", t),
    cyan: (t) => wrap("36", t),
    green: (t) => wrap("32", t),
    yellow: (t) => wrap("33", t),
    red: (t) => wrap("31", t),
    dim: (t) => wrap("2", t),
  };
}

function createBufferedLinePrompter(
  inStream: NodeJS.ReadableStream,
  outStream: NodeJS.WritableStream,
): LinePrompter {
  const rl = createInterface({
    input: inStream,
    output: outStream,
    terminal: Boolean((inStream as TtyStreamLike).isTTY),
  });
  const lines: string[] = [];
  const waiters: { resolve: (line: string) => void; reject: (err: Error) => void }[] = [];
  let closed = false;

  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter.resolve(line);
    } else {
      lines.push(line);
    }
  });

  rl.on("SIGINT", () => {
    while (waiters.length > 0) {
      waiters.shift()!.reject(new TuiCancelledError());
    }
  });

  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()!.reject(
        new Error("Input stream closed before completing wizard"),
      );
    }
  });

  return {
    question(prompt: string): Promise<string> {
      outStream.write(prompt);
      if (lines.length > 0) {
        return Promise.resolve(lines.shift()!);
      }
      if (closed) {
        return Promise.reject(
          new Error("Input stream closed before completing wizard"),
        );
      }
      return new Promise<string>((resolveWait, rejectWait) => {
        waiters.push({ resolve: resolveWait, reject: rejectWait });
      });
    },
    close() {
      rl.close();
    },
  };
}

/**
 * Zero-dependency interactive ANSI TUI session supporting arrow-key menus in real
 * TTY terminals and deterministic numbered fallback on piped/scripted streams.
 */
export class TuiSession {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly rawModeCapable: boolean;
  readonly style: TuiStyle;
  private linePrompter: LinePrompter | undefined;
  private keypressInitialized = false;

  constructor(opts: {
    readonly input?: NodeJS.ReadableStream;
    readonly output?: NodeJS.WritableStream;
    readonly forceLineMode?: boolean;
  } = {}) {
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
    const inTty = this.input as TtyStreamLike;
    const outTty = this.output as TtyStreamLike;
    this.rawModeCapable =
      !opts.forceLineMode &&
      Boolean(inTty.isTTY) &&
      typeof inTty.setRawMode === "function" &&
      Boolean(outTty.isTTY);
    this.style = createTuiStyle(this.output);
  }

  private getTerminalCols(): number {
    const cols = (this.output as TtyStreamLike).columns;
    return typeof cols === "number" && cols >= 40 ? cols : 92;
  }

  private getTerminalRows(): number {
    const rows = (this.output as TtyStreamLike).rows;
    return typeof rows === "number" && rows >= 10 ? rows : 24;
  }

  private ensureKeypressEvents(): void {
    if (!this.keypressInitialized) {
      emitKeypressEvents(this.input);
      this.keypressInitialized = true;
    }
  }

  private setRawModeSafe(enabled: boolean): void {
    const tty = this.input as TtyStreamLike;
    if (typeof tty.setRawMode === "function") {
      try {
        tty.setRawMode(enabled);
      } catch {
        // Ignore raw mode errors on virtual test streams
      }
    }
  }

  private getLinePrompter(): LinePrompter {
    if (!this.linePrompter) {
      this.linePrompter = createBufferedLinePrompter(this.input, this.output);
    }
    return this.linePrompter;
  }

  writeLine(line = ""): void {
    this.output.write(`${line}\n`);
  }

  stepHeader(step: number, total: number, title: string, subtitle?: string): void {
    this.writeLine();
    const s = this.style;
    this.writeLine(s.bold(s.cyan(`[${step}/${total}] ${title}`)));
    if (subtitle) {
      this.writeLine(s.dim(`  ${subtitle}`));
    }
  }

  box(title: string, lines: readonly string[]): void {
    const s = this.style;
    const maxAllowed = Math.max(46, this.getTerminalCols() - 2);
    const titleInnerWidth = visualWidth(title) + 4;
    const contentWidth = lines.reduce(
      (max, line) => Math.max(max, visualWidth(line) + 4),
      titleInnerWidth,
    );
    const boxWidth = Math.min(maxAllowed, Math.max(46, contentWidth));
    const innerWidth = boxWidth - 4;

    const topTailCount = Math.max(2, boxWidth - visualWidth(title) - 5);
    this.writeLine(
      s.cyan(`╭─ `) + s.bold(s.cyan(title)) + s.cyan(` ${"─".repeat(topTailCount)}╮`),
    );
    for (const line of lines) {
      const clipped = truncateVisual(line, innerWidth);
      const pad = Math.max(0, innerWidth - visualWidth(clipped));
      this.writeLine(`${s.cyan("│")} ${clipped}${" ".repeat(pad)} ${s.cyan("│")}`);
    }
    this.writeLine(s.cyan(`╰${"─".repeat(boxWidth - 2)}╯`));
  }

  async select<T extends string>(opts: TuiSelectOptions<T>): Promise<T> {
    if (!this.rawModeCapable) {
      return this.selectLineMode(opts);
    }
    return this.selectRawMode(opts);
  }

  private async selectRawMode<T extends string>(
    opts: TuiSelectOptions<T>,
  ): Promise<T> {
    type InternalOption = TuiSelectOption<T | typeof CUSTOM_SENTINEL>;
    const baseOptions: InternalOption[] = [...opts.options];
    const customOption: InternalOption | undefined = opts.allowCustom
      ? {
          value: CUSTOM_SENTINEL,
          label: opts.allowCustom.label,
          hint: "手动输入自定义值",
        }
      : undefined;
    const initialAll: InternalOption[] = customOption
      ? [...baseOptions, customOption]
      : [...baseOptions];

    if (! initialAll.some((o) => !o.disabled)) {
      throw new Error(`No selectable options available for '${opts.message}'`);
    }

    const searchable = opts.searchable !== false;
    let filterQuery = "";
    let searchActive = false;
    let filtered: InternalOption[] = initialAll;
    let enabledIndices: number[] = [];
    let matchedRegularCount = baseOptions.length;
    let cursor = 0;
    let offset = 0;

    const pageSize = Math.max(
      4,
      Math.min(opts.pageSize ?? 10, this.getTerminalRows() - 6),
    );

    const syncViewport = () => {
      if (cursor < 0) {
        offset = 0;
        return;
      }
      if (cursor < offset) offset = cursor;
      if (cursor >= offset + pageSize) offset = cursor - pageSize + 1;
      const maxOffset = Math.max(0, filtered.length - pageSize);
      offset = Math.max(0, Math.min(offset, maxOffset));
    };

    const rebuildFilter = (preferredValue?: T | typeof CUSTOM_SENTINEL) => {
      const q = filterQuery.trim().toLowerCase();
      if (!q) {
        matchedRegularCount = baseOptions.length;
        filtered = customOption ? [...baseOptions, customOption] : [...baseOptions];
      } else {
        const tokens = q.split(/\s+/).filter(Boolean);
        const matched = baseOptions.filter((opt) => {
          const hay =
            `${opt.label} ${String(opt.value)} ${opt.badge ?? ""} ${opt.hint ?? ""}`.toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        });
        matchedRegularCount = matched.length;
        filtered = customOption ? [...matched, customOption] : matched;
      }

      enabledIndices = [];
      for (let i = 0; i < filtered.length; i += 1) {
        if (!filtered[i]!.disabled) enabledIndices.push(i);
      }

      if (enabledIndices.length === 0) {
        cursor = -1;
      } else {
        const keepIdx =
          preferredValue !== undefined
            ? filtered.findIndex(
                (o) => o.value === preferredValue && !o.disabled,
              )
            : -1;
        cursor = keepIdx !== -1 ? keepIdx : enabledIndices[0]!;
      }
      syncViewport();
    };

    rebuildFilter(opts.initialValue);

    const moveCursor = (delta: number) => {
      if (enabledIndices.length === 0) return;
      const pos = enabledIndices.indexOf(cursor);
      if (pos === -1) {
        cursor = enabledIndices[0]!;
      } else {
        const len = enabledIndices.length;
        const nextPos = (((pos + delta) % len) + len) % len;
        cursor = enabledIndices[nextPos]!;
      }
      syncViewport();
    };

    const s = this.style;
    let lastLineCount = 0;

    const clearFrame = () => {
      if (lastLineCount > 0) {
        this.output.write(`\r\x1b[${lastLineCount}A\x1b[J`);
        lastLineCount = 0;
      }
    };

    const render = () => {
      clearFrame();
      const maxCols = Math.max(40, this.getTerminalCols() - 2);
      const lines: string[] = [];
      const headerHint = searchable
        ? "(↑/↓ 选择, 直接输入或 / 搜索, Enter 确认, Esc 取消)"
        : "(↑/↓ 选择, Enter 确认, Esc 取消)";
      lines.push(
        truncateVisual(
          `${s.cyan("?")} ${s.bold(opts.message)} ${s.dim(headerHint)}`,
          maxCols,
        ),
      );

      const showSearchBar =
        searchable &&
        (searchActive || filterQuery.length > 0 || baseOptions.length >= 12);
      if (showSearchBar) {
        const queryDisplay = filterQuery
          ? `${s.cyan(filterQuery)}${s.dim("▏")}`
          : searchActive
            ? s.dim("输入关键字...▏")
            : s.dim(`输入关键字即时筛选 (共 ${baseOptions.length} 项)`);
        const countDisplay =
          filterQuery.length > 0
            ? ` ${s.dim(`(匹配 ${matchedRegularCount}/${baseOptions.length} · Backspace 删除 · Esc 清空)`)}`
            : "";
        lines.push(
          truncateVisual(
            `  ${s.cyan("🔍 搜索:")} ${queryDisplay}${countDisplay}`,
            maxCols,
          ),
        );
      }

      if (filterQuery.length > 0 && matchedRegularCount === 0) {
        lines.push(
          truncateVisual(
            `  ${s.yellow(`(无匹配 '${filterQuery}' 的项 — 按 Backspace 修改或 Esc 清空)`)}`,
            maxCols,
          ),
        );
      }

      if (offset > 0) {
        lines.push(truncateVisual(`  ${s.dim(`↑ 还有 ${offset} 项`)}`, maxCols));
      }
      const end = Math.min(filtered.length, offset + pageSize);
      for (let i = offset; i < end; i += 1) {
        const item = filtered[i]!;
        const isCurrent = i === cursor;
        const badgePart = item.badge ? ` ${s.dim(item.badge)}` : "";
        const hintPart = item.hint ? `  ${s.dim(item.hint)}` : "";
        if (item.disabled) {
          lines.push(
            truncateVisual(
              `  ${s.dim(`✕ ${item.label}${badgePart} — ${item.disabled}`)}`,
              maxCols,
            ),
          );
        } else if (isCurrent) {
          lines.push(
            truncateVisual(
              `${s.cyan("❯")} ${s.bold(s.cyan(item.label))}${badgePart}${hintPart}`,
              maxCols,
            ),
          );
        } else {
          lines.push(
            truncateVisual(`  ${item.label}${badgePart}${hintPart}`, maxCols),
          );
        }
      }
      if (end < filtered.length) {
        lines.push(
          truncateVisual(
            `  ${s.dim(`↓ 还有 ${filtered.length - end} 项`)}`,
            maxCols,
          ),
        );
      }

      this.output.write(`${lines.join("\n")}\n`);
      lastLineCount = lines.length;
    };

    this.ensureKeypressEvents();
    this.output.write("\x1b[?25l");
    this.setRawModeSafe(true);
    render();

    const choice = await new Promise<InternalOption>((resolveChoice, rejectChoice) => {
      const cleanup = () => {
        this.input.off("keypress", onKeypress);
        this.input.off("close", onClose);
        this.setRawModeSafe(false);
        this.input.pause();
        this.output.write("\x1b[?25h");
      };

      const onClose = () => {
        cleanup();
        clearFrame();
        rejectChoice(new TuiCancelledError("Input closed before selection"));
      };

      const onKeypress = (str: string | undefined, key?: ReadlineKey) => {
        const name = key?.name;
        if (key?.ctrl && name === "c") {
          cleanup();
          clearFrame();
          this.writeLine(`${s.yellow("✖")} ${opts.message} ${s.dim("(已取消)")}`);
          rejectChoice(new TuiCancelledError());
          return;
        }
        if (name === "escape") {
          if (searchable && (filterQuery.length > 0 || searchActive)) {
            filterQuery = "";
            searchActive = false;
            rebuildFilter(opts.initialValue);
            render();
            return;
          }
          cleanup();
          clearFrame();
          this.writeLine(`${s.yellow("✖")} ${opts.message} ${s.dim("(已取消)")}`);
          rejectChoice(new TuiCancelledError());
          return;
        }
        if (searchable && key?.ctrl && name === "u") {
          filterQuery = "";
          rebuildFilter(opts.initialValue);
          render();
          return;
        }
        if (
          searchable &&
          (name === "backspace" || str === "\x7f" || str === "\b")
        ) {
          if (filterQuery.length > 0) {
            const currentVal = cursor >= 0 ? filtered[cursor]?.value : undefined;
            const chars = Array.from(filterQuery);
            chars.pop();
            filterQuery = chars.join("");
            rebuildFilter(currentVal ?? opts.initialValue);
            render();
          } else if (searchActive) {
            searchActive = false;
            render();
          }
          return;
        }
        if (name === "up" || (!searchable && str === "k")) {
          moveCursor(-1);
          render();
          return;
        }
        if (name === "down" || (!searchable && str === "j")) {
          moveCursor(1);
          render();
          return;
        }
        if (name === "pageup") {
          moveCursor(-Math.max(1, pageSize));
          render();
          return;
        }
        if (name === "pagedown") {
          moveCursor(Math.max(1, pageSize));
          render();
          return;
        }
        if (name === "home") {
          if (enabledIndices.length > 0) {
            cursor = enabledIndices[0]!;
            syncViewport();
            render();
          }
          return;
        }
        if (name === "end") {
          if (enabledIndices.length > 0) {
            cursor = enabledIndices[enabledIndices.length - 1]!;
            syncViewport();
            render();
          }
          return;
        }
        if (name === "return" || name === "enter") {
          if (cursor < 0 || cursor >= filtered.length) return;
          const picked = filtered[cursor]!;
          if (picked.disabled) return;
          cleanup();
          clearFrame();
          this.writeLine(
            truncateVisual(
              `${s.green("✓")} ${opts.message}: ${s.cyan(picked.label)}`,
              Math.max(40, this.getTerminalCols() - 2),
            ),
          );
          resolveChoice(picked);
          return;
        }

        if (
          searchable &&
          !key?.ctrl &&
          !key?.meta &&
          typeof str === "string" &&
          str.length > 0
        ) {
          if (str === "/" && !searchActive && filterQuery.length === 0) {
            searchActive = true;
            render();
            return;
          }
          const printable = Array.from(str)
            .filter((ch) => {
              const cp = ch.codePointAt(0) ?? 0;
              return cp >= 0x20 && cp !== 0x7f;
            })
            .join("");
          if (printable.length > 0) {
            const currentVal = cursor >= 0 ? filtered[cursor]?.value : undefined;
            searchActive = true;
            filterQuery += printable;
            rebuildFilter(currentVal);
            render();
          }
        }
      };

      this.input.on("keypress", onKeypress);
      this.input.once("close", onClose);
      this.input.resume();
    });

    if (choice.value === CUSTOM_SENTINEL && opts.allowCustom) {
      const customVal = await this.text({
        message: opts.allowCustom.prompt ?? opts.allowCustom.label,
        ...(opts.allowCustom.defaultValue !== undefined
          ? { defaultValue: opts.allowCustom.defaultValue }
          : {}),
        ...(opts.allowCustom.validate
          ? { validate: opts.allowCustom.validate }
          : {}),
      });
      return customVal as T;
    }

    return choice.value as T;
  }

  private async selectLineMode<T extends string>(
    opts: TuiSelectOptions<T>,
  ): Promise<T> {
    const s = this.style;
    const rl = this.getLinePrompter();
    const defaultOpt =
      opts.options.find((o) => o.value === opts.initialValue && !o.disabled) ??
      opts.options.find((o) => !o.disabled);

    this.writeLine(`  ${s.bold(opts.message)}`);
    opts.options.forEach((opt, idx) => {
      const badge = opt.badge ? ` ${opt.badge}` : "";
      const hint = opt.hint ? ` — ${opt.hint}` : "";
      if (opt.disabled) {
        this.writeLine(`    ${idx + 1}) [不可选] ${opt.label}${badge} (${opt.disabled})`);
      } else {
        this.writeLine(`    ${idx + 1}) ${opt.label}${badge}${hint}`);
      }
    });
    if (opts.allowCustom) {
      this.writeLine(`    *) ${opts.allowCustom.label}`);
    }

    while (true) {
      const searchHint =
        opts.searchable !== false && opts.options.length >= 8
          ? " (输入 ?关键字 搜索)"
          : "";
      const defaultTag = defaultOpt ? ` [${defaultOpt.value}]` : "";
      const raw = (
        await rl.question(`  选择编号或输入值${searchHint}${defaultTag}: `)
      ).trim();
      if (!raw) {
        if (defaultOpt) return defaultOpt.value;
        this.writeLine(s.red("  无可用默认值，请输入编号或值。"));
        continue;
      }

      if (opts.searchable !== false && raw.startsWith("?") && raw.length > 1) {
        const tokens = raw
          .slice(1)
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        let matchCount = 0;
        opts.options.forEach((opt, idx) => {
          const hay =
            `${opt.label} ${opt.value} ${opt.badge ?? ""} ${opt.hint ?? ""}`.toLowerCase();
          if (tokens.every((tok) => hay.includes(tok))) {
            matchCount += 1;
            const badge = opt.badge ? ` ${opt.badge}` : "";
            const hint = opt.hint ? ` — ${opt.hint}` : "";
            if (opt.disabled) {
              this.writeLine(
                `    ${idx + 1}) [不可选] ${opt.label}${badge} (${opt.disabled})`,
              );
            } else {
              this.writeLine(`    ${idx + 1}) ${opt.label}${badge}${hint}`);
            }
          }
        });
        if (matchCount === 0) {
          this.writeLine(s.yellow(`  无匹配 '${raw.slice(1).trim()}' 的选项。`));
        }
        continue;
      }

      const aliasHit = opts.lineAliases?.[raw.toLowerCase()];
      if (aliasHit !== undefined) {
        const matched = opts.options.find((o) => o.value === aliasHit);
        if (matched?.disabled) {
          this.writeLine(s.red(`  [不可选] ${matched.disabled}`));
          continue;
        }
        return aliasHit;
      }

      if (/^\d+$/.test(raw)) {
        const num = Number(raw);
        if (num >= 1 && num <= opts.options.length) {
          const picked = opts.options[num - 1]!;
          if (picked.disabled) {
            this.writeLine(s.red(`  [不可选] ${picked.disabled}`));
            continue;
          }
          return picked.value;
        }
      }

      const exact = opts.options.find((o) => o.value === raw);
      if (exact) {
        if (exact.disabled) {
          this.writeLine(s.red(`  [不可选] ${exact.disabled}`));
          continue;
        }
        return exact.value;
      }

      if (opts.allowCustom) {
        if (opts.allowCustom.validate) {
          const errMsg = opts.allowCustom.validate(raw);
          if (errMsg) {
            this.writeLine(s.red(`  ${errMsg}`));
            continue;
          }
        }
        return raw as T;
      }

      this.writeLine(
        s.red(`  无效选择 '${raw}'，请输入 1-${opts.options.length} 或列表内的有效值。`),
      );
    }
  }

  async confirm(opts: TuiConfirmOptions): Promise<boolean> {
    if (!this.rawModeCapable) {
      const rl = this.getLinePrompter();
      const hint = opts.defaultValue ? "Y/n" : "y/N";
      while (true) {
        const raw = (await rl.question(`  ${opts.message} [${hint}]: `))
          .trim()
          .toLowerCase();
        if (!raw) return opts.defaultValue;
        if (raw === "y" || raw === "yes") return true;
        if (raw === "n" || raw === "no") return false;
      }
    }

    const s = this.style;
    let value = opts.defaultValue;
    let lastLines = 0;

    const clear = () => {
      if (lastLines > 0) {
        this.output.write(`\r\x1b[${lastLines}A\x1b[J`);
        lastLines = 0;
      }
    };

    const render = () => {
      clear();
      const yesBadge = value ? s.bold(s.green("● 是")) : s.dim("○ 是");
      const noBadge = !value ? s.bold(s.yellow("● 否")) : s.dim("○ 否");
      const line = truncateVisual(
        `${s.cyan("?")} ${s.bold(opts.message)}  ${yesBadge}  ${noBadge}  ${s.dim("(←/→ 切换, Enter 确认)")}`,
        Math.max(40, this.getTerminalCols() - 2),
      );
      this.output.write(`${line}\n`);
      lastLines = 1;
    };

    this.ensureKeypressEvents();
    this.output.write("\x1b[?25l");
    this.setRawModeSafe(true);
    render();

    return new Promise<boolean>((resolveConfirm, rejectConfirm) => {
      const cleanup = () => {
        this.input.off("keypress", onKeypress);
        this.input.off("close", onClose);
        this.setRawModeSafe(false);
        this.input.pause();
        this.output.write("\x1b[?25h");
      };

      const onClose = () => {
        cleanup();
        clear();
        rejectConfirm(new TuiCancelledError("Input closed before confirm"));
      };

      const onKeypress = (str: string | undefined, key?: ReadlineKey) => {
        const name = key?.name;
        if ((key?.ctrl && name === "c") || name === "escape") {
          cleanup();
          clear();
          this.writeLine(`${s.yellow("✖")} ${opts.message} ${s.dim("(已取消)")}`);
          rejectConfirm(new TuiCancelledError());
          return;
        }
        if (
          name === "left" ||
          name === "right" ||
          name === "up" ||
          name === "down" ||
          name === "tab" ||
          str === "h" ||
          str === "l" ||
          str === " "
        ) {
          value = !value;
          render();
          return;
        }
        if (str?.toLowerCase() === "y") {
          value = true;
          render();
          return;
        }
        if (str?.toLowerCase() === "n") {
          value = false;
          render();
          return;
        }
        if (name === "return" || name === "enter") {
          cleanup();
          clear();
          this.writeLine(
            `${s.green("✓")} ${opts.message}: ${value ? s.cyan("是") : s.dim("否")}`,
          );
          resolveConfirm(value);
        }
      };

      this.input.on("keypress", onKeypress);
      this.input.once("close", onClose);
      this.input.resume();
    });
  }

  async text(opts: TuiTextOptions): Promise<string> {
    const s = this.style;
    if (!this.rawModeCapable) {
      const rl = this.getLinePrompter();
      const suffix = opts.defaultValue ? ` [${opts.defaultValue}]` : "";
      const hintLine = opts.hint ? ` (${opts.hint})` : "";
      while (true) {
        const raw = await rl.question(`  ${opts.message}${hintLine}${suffix}: `);
        const trimmedOrRaw = opts.preserveWhitespace ? raw : raw.trim();
        const val =
          trimmedOrRaw.length > 0 ? trimmedOrRaw : (opts.defaultValue ?? "");
        if (opts.validate) {
          const errMsg = opts.validate(val);
          if (errMsg) {
            this.writeLine(s.red(`  ${errMsg}`));
            continue;
          }
        }
        return val;
      }
    }

    if (opts.mask) {
      return this.textMaskedRaw(opts);
    }

    while (true) {
      const defaultTag = opts.defaultValue ? ` ${s.dim(`[${opts.defaultValue}]`)}` : "";
      const hintTag = opts.hint ? ` ${s.dim(`(${opts.hint})`)}` : "";
      const prompt = `${s.cyan("?")} ${s.bold(opts.message)}${hintTag}${defaultTag}: `;
      const raw = await new Promise<string>((resolveLine, rejectLine) => {
        const rl = createInterface({
          input: this.input,
          output: this.output,
          terminal: true,
        });
        let settled = false;
        rl.on("SIGINT", () => {
          if (settled) return;
          settled = true;
          rl.close();
          this.writeLine();
          rejectLine(new TuiCancelledError());
        });
        rl.on("close", () => {
          if (settled) return;
          settled = true;
          rejectLine(new TuiCancelledError("Input closed before text entry"));
        });
        this.input.resume();
        rl.question(prompt, (answer) => {
          if (settled) return;
          settled = true;
          rl.close();
          resolveLine(opts.preserveWhitespace ? answer : answer.trim());
        });
      });

      const val = raw.length > 0 ? raw : (opts.defaultValue ?? "");
      if (opts.validate) {
        const errMsg = opts.validate(val);
        if (errMsg) {
          this.writeLine(s.red(`  ${errMsg}`));
          continue;
        }
      }
      return val;
    }
  }

  private async textMaskedRaw(opts: TuiTextOptions): Promise<string> {
    const s = this.style;
    const hintTag = opts.hint ? ` ${s.dim(`(${opts.hint})`)}` : "";
    const defaultTag = opts.defaultValue ? ` ${s.dim("[已配置·直接回车保持]")}` : "";

    while (true) {
      this.output.write(`${s.cyan("?")} ${s.bold(opts.message)}${hintTag}${defaultTag}: `);
      this.ensureKeypressEvents();
      this.setRawModeSafe(true);

      const raw = await new Promise<string>((resolveMasked, rejectMasked) => {
        let buffer = "";
        const cleanup = () => {
          this.input.off("keypress", onKeypress);
          this.input.off("close", onClose);
          this.setRawModeSafe(false);
          this.input.pause();
        };
        const onClose = () => {
          cleanup();
          this.output.write("\n");
          rejectMasked(new TuiCancelledError("Input closed during masked entry"));
        };
        const onKeypress = (str: string | undefined, key?: ReadlineKey) => {
          const name = key?.name;
          if ((key?.ctrl && name === "c") || name === "escape") {
            cleanup();
            this.output.write("\n");
            this.writeLine(`${s.yellow("✖")} ${opts.message} ${s.dim("(已取消)")}`);
            rejectMasked(new TuiCancelledError());
            return;
          }
          if (name === "backspace") {
            const cps = Array.from(buffer);
            if (cps.length > 0) {
              cps.pop();
              buffer = cps.join("");
              this.output.write("\b \b");
            }
            return;
          }
          if (name === "return" || name === "enter") {
            cleanup();
            this.output.write("\r\x1b[K");
            resolveMasked(opts.preserveWhitespace ? buffer : buffer.trim());
            return;
          }
          if (str && !key?.ctrl && !key?.meta) {
            const printable = Array.from(str).filter((ch) => {
              const cp = ch.codePointAt(0) ?? 0;
              return cp >= 0x20 && cp !== 0x7f;
            });
            if (printable.length > 0) {
              buffer += printable.join("");
              this.output.write("•".repeat(printable.length));
            }
          }
        };

        this.input.on("keypress", onKeypress);
        this.input.once("close", onClose);
        this.input.resume();
      });

      const val = raw.length > 0 ? raw : (opts.defaultValue ?? "");
      if (opts.validate) {
        const errMsg = opts.validate(val);
        if (errMsg) {
          this.writeLine(s.red(`  ${errMsg}`));
          continue;
        }
      }
      this.writeLine(
        `${s.green("✓")} ${opts.message}: ${val ? s.cyan("******") : s.dim("(留空)")}`,
      );
      return val;
    }
  }

  close(): void {
    this.setRawModeSafe(false);
    this.output.write("\x1b[?25h");
    if (this.linePrompter) {
      this.linePrompter.close();
      this.linePrompter = undefined;
    }
  }
}
