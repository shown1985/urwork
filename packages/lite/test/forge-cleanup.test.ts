import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDefaultLiteConfig,
  DEFAULT_LITE_CONFIG_FILENAME,
  defaultCommandRunner,
  redactSecrets,
  runLiteCli,
} from "../src/index.ts";
import type { LiteCliIo, LiteCommandRunner } from "../src/index.ts";

const TEST_GITEA_SECRET = "gitea_tok_super_secret_never_leak_991122";
const TEST_REPO_SLUG = "team/demo-app";

interface MockLabel {
  id: number;
  name: string;
  color: string;
}

interface MockIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  html_url: string;
  labels: MockLabel[];
  pull_request: Record<string, unknown> | null;
}

interface MockReview {
  id: number;
  user: { login: string };
  state: string;
  dismissed?: boolean;
}

interface MockPr {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  merged_at: string | null;
  mergeable: boolean;
  html_url: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  draft?: boolean;
}

interface MockCommitStatus {
  state: string;
  statuses: Array<{ status: string; context: string }> | null;
}

interface MockGiteaState {
  nextLabelId: number;
  nextIssueNumber: number;
  labels: MockLabel[];
  issues: MockIssue[];
  prs: MockPr[];
  statusesBySha: Map<string, MockCommitStatus>;
  reviewsByPr: Map<number, MockReview[]>;
  mergePayloads: Array<{ prNumber: number; body: Record<string, unknown> }>;
  forceErrorWithSecret: boolean;
}

function createInitialMockState(): MockGiteaState {
  return {
    nextLabelId: 10,
    nextIssueNumber: 1,
    labels: [],
    issues: [],
    prs: [],
    statusesBySha: new Map(),
    reviewsByPr: new Map(),
    mergePayloads: [],
    forceErrorWithSecret: false,
  };
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectPromise);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function startMockGiteaServer(): Promise<{
  readonly server: Server;
  readonly baseUrl: string;
  readonly state: MockGiteaState;
  readonly reset: () => void;
}> {
  let state = createInitialMockState();

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization ?? "";
    if (state.forceErrorWithSecret) {
      sendJson(res, 500, {
        message: `Backend exploded with header ${auth} and token ${TEST_GITEA_SECRET}`,
      });
      return;
    }
    if (auth !== `token ${TEST_GITEA_SECRET}`) {
      sendJson(res, 401, { message: "Unauthorized" });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const prefix = `/api/v1/repos/${TEST_REPO_SLUG}`;
    const rawBody = method === "POST" || method === "PATCH" ? await readRequestBody(req) : "";
    const jsonBody = rawBody.length > 0 ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    // Labels
    if (url.pathname === `${prefix}/labels` && method === "GET") {
      sendJson(res, 200, state.labels);
      return;
    }
    if (url.pathname === `${prefix}/labels` && method === "POST") {
      const label: MockLabel = {
        id: state.nextLabelId++,
        name: String(jsonBody["name"] ?? ""),
        color: String(jsonBody["color"] ?? "#cccccc"),
      };
      state.labels.push(label);
      sendJson(res, 201, label);
      return;
    }

    // Issues list / create
    if (url.pathname === `${prefix}/issues` && method === "GET") {
      const reqState = url.searchParams.get("state") ?? "open";
      const reqLabels = url.searchParams.get("labels");
      let items = state.issues.filter((i) => i.state === reqState);
      if (reqLabels) {
        items = items.filter((i) => i.labels.some((l) => l.name === reqLabels));
      }
      sendJson(res, 200, items);
      return;
    }
    if (url.pathname === `${prefix}/issues` && method === "POST") {
      const num = state.nextIssueNumber++;
      const labelIds = Array.isArray(jsonBody["labels"]) ? jsonBody["labels"] : [];
      const attached = state.labels.filter((l) => labelIds.includes(l.id));
      const issue: MockIssue = {
        number: num,
        title: String(jsonBody["title"] ?? ""),
        body: String(jsonBody["body"] ?? ""),
        state: "open",
        html_url: `http://mock.gitea/${TEST_REPO_SLUG}/issues/${num}`,
        labels: attached,
        pull_request: null,
      };
      state.issues.push(issue);
      sendJson(res, 201, issue);
      return;
    }

    // Single issue
    const issueMatch = url.pathname.match(new RegExp(`^${prefix}/issues/(\\d+)$`));
    if (issueMatch && method === "GET") {
      const num = Number.parseInt(issueMatch[1] ?? "0", 10);
      const found = state.issues.find((i) => i.number === num);
      if (!found) {
        sendJson(res, 404, { message: "Issue not found" });
        return;
      }
      sendJson(res, 200, found);
      return;
    }

    // Pull requests list / create
    if (url.pathname === `${prefix}/pulls` && method === "GET") {
      const reqState = url.searchParams.get("state") ?? "open";
      const items = state.prs.filter((p) => p.state === reqState);
      sendJson(res, 200, items);
      return;
    }
    if (url.pathname === `${prefix}/pulls` && method === "POST") {
      const num = state.nextIssueNumber++;
      const pr: MockPr = {
        number: num,
        title: String(jsonBody["title"] ?? ""),
        body: String(jsonBody["body"] ?? ""),
        state: "open",
        merged: false,
        merged_at: null,
        mergeable: true,
        html_url: `http://mock.gitea/${TEST_REPO_SLUG}/pulls/${num}`,
        head: {
          ref: String(jsonBody["head"] ?? ""),
          sha: "1111111111111111111111111111111111111111",
        },
        base: {
          ref: String(jsonBody["base"] ?? "main"),
        },
        ...(jsonBody["draft"] === true ? { draft: true } : {}),
      };
      state.prs.push(pr);
      // Also mirror PR into issues list to verify /issues filters out pull_request != null.
      state.issues.push({
        number: num,
        title: pr.title,
        body: pr.body,
        state: "open",
        html_url: pr.html_url,
        labels: [],
        pull_request: { merged: false },
      });
      sendJson(res, 201, pr);
      return;
    }

    // Single PR GET / PATCH
    const prMatch = url.pathname.match(new RegExp(`^${prefix}/pulls/(\\d+)$`));
    if (prMatch) {
      const num = Number.parseInt(prMatch[1] ?? "0", 10);
      const pr = state.prs.find((p) => p.number === num);
      if (!pr) {
        sendJson(res, 404, { message: "PR not found" });
        return;
      }
      if (method === "GET") {
        sendJson(res, 200, pr);
        return;
      }
      if (method === "PATCH") {
        if (typeof jsonBody["title"] === "string") pr.title = jsonBody["title"];
        if (typeof jsonBody["body"] === "string") pr.body = jsonBody["body"];
        sendJson(res, 200, pr);
        return;
      }
    }

    // PR reviews
    const reviewsMatch = url.pathname.match(new RegExp(`^${prefix}/pulls/(\\d+)/reviews$`));
    if (reviewsMatch && method === "GET") {
      const num = Number.parseInt(reviewsMatch[1] ?? "0", 10);
      sendJson(res, 200, state.reviewsByPr.get(num) ?? []);
      return;
    }

    // PR merge
    const mergeMatch = url.pathname.match(new RegExp(`^${prefix}/pulls/(\\d+)/merge$`));
    if (mergeMatch && method === "POST") {
      const num = Number.parseInt(mergeMatch[1] ?? "0", 10);
      const pr = state.prs.find((p) => p.number === num);
      if (!pr) {
        sendJson(res, 404, { message: "PR not found" });
        return;
      }
      state.mergePayloads.push({ prNumber: num, body: jsonBody });
      pr.state = "closed";
      pr.merged = true;
      pr.merged_at = "2026-01-01T00:00:00Z";
      res.writeHead(200);
      res.end();
      return;
    }

    // Commit combined status
    const statusMatch = url.pathname.match(
      new RegExp(`^${prefix}/commits/([^/]+)/status$`),
    );
    if (statusMatch && method === "GET") {
      const sha = decodeURIComponent(statusMatch[1] ?? "");
      const st = state.statusesBySha.get(sha) ?? { state: "", statuses: null };
      sendJson(res, 200, st);
      return;
    }

    sendJson(res, 404, { message: `Unhandled route: ${method} ${url.pathname}` });
  });

  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("Expected TCP server address");
      }
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolvePromise({
        server,
        baseUrl,
        get state() {
          return state;
        },
        reset: () => {
          state = createInitialMockState();
        },
      });
    });
  });
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createTempGitFixture(prefix: string): {
  readonly root: string;
  readonly bareDir: string;
  readonly repoDir: string;
  readonly cleanup: () => void;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const bareDir = join(root, "origin.git");
  const repoDir = join(root, "repo");
  mkdirSync(bareDir);
  git(bareDir, ["init", "--bare", "-b", "main"]);
  git(root, ["clone", bareDir, repoDir]);
  git(repoDir, ["checkout", "-B", "main"]);
  writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "chore: initial commit"]);
  git(repoDir, ["push", "-u", "origin", "main"]);
  return {
    root,
    bareDir,
    repoDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function writeLiteConfig(
  repoDir: string,
  overrides?: {
    readonly forge?: Record<string, unknown>;
    readonly pr?: Record<string, unknown>;
  },
): string {
  const base = createDefaultLiteConfig();
  const cfg = {
    ...base,
    ...(overrides?.forge !== undefined ? { forge: overrides.forge } : {}),
    ...(overrides?.pr !== undefined ? { pr: { ...base.pr, ...overrides.pr } } : {}),
  };
  const cfgPath = join(repoDir, DEFAULT_LITE_CONFIG_FILENAME);
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  return cfgPath;
}

function createIo(
  cwd: string,
  opts?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly commandRunner?: LiteCommandRunner;
  },
): {
  readonly io: LiteCliIo;
  readonly out: string[];
  readonly err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      cwd,
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      ...(opts?.env !== undefined ? { env: opts.env } : {}),
      ...(opts?.commandRunner !== undefined ? { commandRunner: opts.commandRunner } : {}),
    },
    out,
    err,
  };
}

describe("@urwork/lite forge (Gitea & GitHub) and two-stage cleanup", () => {
  let mockGitea: Awaited<ReturnType<typeof startMockGiteaServer>>;

  before(async () => {
    mockGitea = await startMockGiteaServer();
  });

  after(async () => {
    await new Promise<void>((resolvePromise) => {
      mockGitea.server.close(() => resolvePromise());
    });
  });

  it("manages Gitea issues end-to-end (epic/story/bug, auto labels, Refs #epic, PR filtering, dry-run, symlink guard)", async () => {
    mockGitea.reset();
    const fixture = createTempGitFixture("urwork-lite-issues-");
    try {
      writeLiteConfig(fixture.repoDir, {
        forge: {
          provider: "gitea",
          baseUrl: mockGitea.baseUrl,
          repo: TEST_REPO_SLUG,
          tokenEnvVar: "GITEA_TOKEN",
        },
      });
      const env = { ...process.env, GITEA_TOKEN: TEST_GITEA_SECRET };

      // Dry-run does not mutate Gitea and works even without token
      const dryCap = createIo(fixture.repoDir, { env: { PATH: process.env["PATH"] } });
      assert.equal(
        await runLiteCli(
          [
            "issue",
            "create",
            "--type",
            "epic",
            "--title",
            "CSV Export Initiative",
            "--body",
            "- OpenDesign: https://opendesign.example/e1",
            "--dry-run",
            "--repo",
            fixture.repoDir,
          ],
          dryCap.io,
        ),
        0,
      );
      const dryJson = JSON.parse(dryCap.out.join("\n")) as {
        ok: boolean;
        dryRun: boolean;
        action: string;
        label: string;
      };
      assert.equal(dryJson.ok, true);
      assert.equal(dryJson.dryRun, true);
      assert.equal(dryJson.action, "would_create");
      assert.equal(dryJson.label, "type:epic");
      assert.equal(mockGitea.state.issues.length, 0);

      // Missing token fails closed without leaking any secrets
      const noTokCap = createIo(fixture.repoDir, { env: { PATH: process.env["PATH"] } });
      assert.equal(
        await runLiteCli(["issue", "list", "--repo", fixture.repoDir], noTokCap.io),
        1,
      );
      assert.match(noTokCap.out.join("\n"), /Missing environment variable 'GITEA_TOKEN'/);

      // Symlinked --body-file fails closed
      const realBodyFile = join(fixture.root, "body.md");
      writeFileSync(realBodyFile, "Story details\n", "utf8");
      const symBodyFile = join(fixture.root, "body-link.md");
      symlinkSync(realBodyFile, symBodyFile);
      const symCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "issue",
            "create",
            "--type",
            "story",
            "--title",
            "Bad symlink story",
            "--body-file",
            symBodyFile,
            "--repo",
            fixture.repoDir,
          ],
          symCap.io,
        ),
        1,
      );
      assert.match(symCap.out.join("\n"), /symlinked file/);

      // Create epic (#1), story linked to epic (#2), bug (#3)
      const epicCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "issue",
            "create",
            "--type",
            "epic",
            "--title",
            "CSV Export Initiative",
            "--body",
            "Prototype: https://opendesign.example/epic-1",
            "--repo",
            fixture.repoDir,
          ],
          epicCap.io,
        ),
        0,
      );
      const epicJson = JSON.parse(epicCap.out.join("\n")) as {
        issue: { number: number; labels: string[] };
      };
      assert.equal(epicJson.issue.number, 1);
      assert.deepEqual(epicJson.issue.labels, ["type:epic"]);

      const storyCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "issue",
            "create",
            "--type",
            "story",
            "--epic",
            "1",
            "--title",
            "Export serializer",
            "--body-file",
            realBodyFile,
            "--repo",
            fixture.repoDir,
          ],
          storyCap.io,
        ),
        0,
      );
      const storyJson = JSON.parse(storyCap.out.join("\n")) as {
        issue: { number: number; body: string; labels: string[] };
      };
      assert.equal(storyJson.issue.number, 2);
      assert.deepEqual(storyJson.issue.labels, ["type:story"]);
      assert.match(storyJson.issue.body, /Refs #1/);

      const bugCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "issue",
            "create",
            "--type",
            "bug",
            "--epic",
            "1",
            "--title",
            "Fix quoting",
            "--body",
            "Already mentions #1 inline",
            "--repo",
            fixture.repoDir,
          ],
          bugCap.io,
        ),
        0,
      );
      const bugJson = JSON.parse(bugCap.out.join("\n")) as {
        issue: { number: number; body: string; labels: string[] };
      };
      assert.equal(bugJson.issue.number, 3);
      assert.equal(bugJson.issue.body, "Already mentions #1 inline");

      // Inject a PR record into mock Gitea's /issues array to verify PR filtering
      mockGitea.state.issues.push({
        number: 99,
        title: "A Pull Request",
        body: "",
        state: "open",
        html_url: "http://mock.gitea/team/demo-app/pulls/99",
        labels: [],
        pull_request: { merged: false },
      });

      const listAllCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["issue", "list", "--repo", fixture.repoDir], listAllCap.io),
        0,
      );
      const listAllJson = JSON.parse(listAllCap.out.join("\n")) as {
        issues: Array<{ number: number }>;
      };
      assert.deepEqual(
        listAllJson.issues.map((i) => i.number),
        [1, 2, 3],
      );

      const listStoryCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          ["issue", "list", "--type", "story", "--repo", fixture.repoDir],
          listStoryCap.io,
        ),
        0,
      );
      const listStoryJson = JSON.parse(listStoryCap.out.join("\n")) as {
        issues: Array<{ number: number }>;
      };
      assert.deepEqual(
        listStoryJson.issues.map((i) => i.number),
        [2],
      );

      const viewCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["issue", "view", "2", "--repo", fixture.repoDir], viewCap.io),
        0,
      );
      const viewJson = JSON.parse(viewCap.out.join("\n")) as {
        issue: { number: number; title: string; body: string };
      };
      assert.equal(viewJson.issue.number, 2);
      assert.equal(viewJson.issue.title, "Export serializer");
      assert.match(viewJson.issue.body, /Story details/);

      // Viewing a PR number as an issue fails closed
      const viewPrCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["issue", "view", "99", "--repo", fixture.repoDir], viewPrCap.io),
        1,
      );
      assert.match(viewPrCap.out.join("\n"), /pull request/);
    } finally {
      fixture.cleanup();
    }
  });

  it("enforces all 4 pr open preflight gates, dry-run, and idempotent PR creation/update on Gitea", async () => {
    mockGitea.reset();
    const fixture = createTempGitFixture("urwork-lite-pr-open-");
    try {
      writeLiteConfig(fixture.repoDir, {
        forge: {
          provider: "gitea",
          baseUrl: mockGitea.baseUrl,
          repo: TEST_REPO_SLUG,
          tokenEnvVar: "GITEA_TOKEN",
        },
        pr: {
          baseBranch: "main",
          includeArtifacts: false,
        },
      });
      git(fixture.repoDir, ["add", DEFAULT_LITE_CONFIG_FILENAME]);
      git(fixture.repoDir, ["commit", "-m", "chore: add lite config"]);
      git(fixture.repoDir, ["push", "origin", "main"]);

      const env = { ...process.env, GITEA_TOKEN: TEST_GITEA_SECRET };

      // Gate 1: Cannot open PR from base branch 'main'
      const onMainCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["pr", "open", "--repo", fixture.repoDir, "--dry-run"], onMainCap.io),
        1,
      );
      assert.match(onMainCap.out.join("\n"), /base branch 'main'/);

      // Create feature branch with 0 commits ahead -> Gate 4 fails
      git(fixture.repoDir, ["checkout", "-b", "feature/csv-export"]);
      const zeroAheadCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["pr", "open", "--repo", fixture.repoDir, "--dry-run"], zeroAheadCap.io),
        1,
      );
      assert.match(zeroAheadCap.out.join("\n"), /0 commits ahead/);

      // Gate 2: Dirty working tree fails
      writeFileSync(join(fixture.repoDir, "src.ts"), "export const x = 1;\n", "utf8");
      const dirtyCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["pr", "open", "--repo", fixture.repoDir, "--dry-run"], dirtyCap.io),
        1,
      );
      assert.match(dirtyCap.out.join("\n"), /not clean/);

      // Commit code + .urwork-lite/ artifact -> Gate 3 blocks when includeArtifacts: false
      mkdirSync(join(fixture.repoDir, ".urwork-lite/csv-export"), { recursive: true });
      writeFileSync(
        join(fixture.repoDir, ".urwork-lite/csv-export/backlog.json"),
        "{}\n",
        "utf8",
      );
      git(fixture.repoDir, ["add", "src.ts", ".urwork-lite/csv-export/backlog.json"]);
      git(fixture.repoDir, ["commit", "-m", "feat: add serializer with artifact"]);

      const artBlockedCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["pr", "open", "--repo", fixture.repoDir, "--dry-run"], artBlockedCap.io),
        1,
      );
      assert.match(artBlockedCap.out.join("\n"), /artifact directory '\.urwork-lite'/);

      // Allow when pr.includeArtifacts: true
      const allowCfgPath = join(fixture.root, "allow-artifacts.json");
      const cfgAllow = {
        ...createDefaultLiteConfig(),
        forge: {
          provider: "gitea",
          baseUrl: mockGitea.baseUrl,
          repo: TEST_REPO_SLUG,
        },
        pr: {
          baseBranch: "main",
          includeArtifacts: true,
        },
      };
      writeFileSync(allowCfgPath, JSON.stringify(cfgAllow, null, 2), "utf8");
      // Put allow-artifacts config inside repoDir temporarily via --config pointing to repoDir?
      // Better: test with updated config committed on branch, then remove artifact for clean run.
      writeLiteConfig(fixture.repoDir, {
        forge: {
          provider: "gitea",
          baseUrl: mockGitea.baseUrl,
          repo: TEST_REPO_SLUG,
        },
        pr: {
          baseBranch: "main",
          includeArtifacts: true,
        },
      });
      git(fixture.repoDir, ["add", DEFAULT_LITE_CONFIG_FILENAME]);
      git(fixture.repoDir, ["commit", "-m", "chore: allow artifacts"]);

      const artAllowedCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["pr", "open", "--repo", fixture.repoDir, "--dry-run"], artAllowedCap.io),
        0,
      );
      const artAllowedJson = JSON.parse(artAllowedCap.out.join("\n")) as {
        ok: boolean;
        action: string;
        preflight: { artifactsClean: boolean };
      };
      assert.equal(artAllowedJson.ok, true);
      assert.equal(artAllowedJson.action, "would_open");
      assert.equal(artAllowedJson.preflight.artifactsClean, true);

      // Remove .urwork-lite/ and switch back to includeArtifacts: false
      rmSync(join(fixture.repoDir, ".urwork-lite"), { recursive: true, force: true });
      writeLiteConfig(fixture.repoDir, {
        forge: {
          provider: "gitea",
          baseUrl: mockGitea.baseUrl,
          repo: TEST_REPO_SLUG,
        },
        pr: {
          baseBranch: "main",
          includeArtifacts: false,
        },
      });
      git(fixture.repoDir, ["add", "-A"]);
      git(fixture.repoDir, ["commit", "-m", "feat: clean feature commit"]);

      // Gate 4: Advance origin/main so feature branch is behind origin/main
      const mainUpdater = join(fixture.root, "main-updater");
      git(fixture.root, ["clone", fixture.bareDir, mainUpdater]);
      git(mainUpdater, ["checkout", "main"]);
      writeFileSync(join(mainUpdater, "HOTFIX.md"), "hotfix\n", "utf8");
      git(mainUpdater, ["add", "HOTFIX.md"]);
      git(mainUpdater, ["commit", "-m", "fix: hotfix on main"]);
      git(mainUpdater, ["push", "origin", "main"]);

      git(fixture.repoDir, ["fetch", "origin"]);
      const behindCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["pr", "open", "--repo", fixture.repoDir, "--dry-run"], behindCap.io),
        1,
      );
      assert.match(behindCap.out.join("\n"), /1 commit\(s\) behind 'origin\/main'/);

      // Rebase feature branch onto origin/main -> all 4 preflight gates pass!
      git(fixture.repoDir, ["rebase", "origin/main"]);

      // First real open creates PR #1
      const open1Cap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "open",
            "--repo",
            fixture.repoDir,
            "--title",
            "feat: CSV export v1",
            "--body",
            "Closes #2",
          ],
          open1Cap.io,
        ),
        0,
      );
      const open1Json = JSON.parse(open1Cap.out.join("\n")) as {
        ok: boolean;
        action: string;
        number: number;
        title: string;
      };
      assert.equal(open1Json.ok, true);
      assert.equal(open1Json.action, "created");
      assert.equal(open1Json.number, 1);
      assert.equal(mockGitea.state.prs.length, 1);

      // Second real open updates PR #1 idempotently (NO duplicate PR!)
      const open2Cap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "open",
            "--repo",
            fixture.repoDir,
            "--title",
            "feat: CSV export v2",
            "--body",
            "Closes #2\n\nRefs #1",
          ],
          open2Cap.io,
        ),
        0,
      );
      const open2Json = JSON.parse(open2Cap.out.join("\n")) as {
        ok: boolean;
        action: string;
        number: number;
        title: string;
      };
      assert.equal(open2Json.ok, true);
      assert.equal(open2Json.action, "updated");
      assert.equal(open2Json.number, 1);
      assert.equal(open2Json.title, "feat: CSV export v2");
      assert.equal(mockGitea.state.prs.length, 1);
    } finally {
      fixture.cleanup();
    }
  });

  it("evaluates pr status, all 4 pr merge hard gates, and never leaks plaintext tokens", async () => {
    mockGitea.reset();
    const fixture = createTempGitFixture("urwork-lite-pr-merge-");
    try {
      writeLiteConfig(fixture.repoDir, {
        forge: {
          provider: "gitea",
          baseUrl: mockGitea.baseUrl,
          repo: TEST_REPO_SLUG,
          tokenEnvVar: "GITEA_TOKEN",
        },
        pr: {
          baseBranch: "main",
          mergeStrategy: "squash",
        },
      });
      const env = { ...process.env, GITEA_TOKEN: TEST_GITEA_SECRET };

      const headSha = "abcdef0123456789abcdef0123456789abcdef01";
      const wrongSha = "0000000000000000000000000000000000000000";
      mockGitea.state.prs.push({
        number: 7,
        title: "Add feature",
        body: "Closes #2",
        state: "open",
        merged: false,
        merged_at: null,
        mergeable: true,
        html_url: `http://mock.gitea/${TEST_REPO_SLUG}/pulls/7`,
        head: { ref: "feature/add-feat", sha: headSha },
        base: { ref: "main" },
      });

      // Empty commit statuses (statuses: null, state: "") -> checks.passed === true
      mockGitea.state.statusesBySha.set(headSha, { state: "", statuses: null });
      // Reviewer requests changes, then comments -> still unresolved
      mockGitea.state.reviewsByPr.set(7, [
        { id: 1, user: { login: "alice" }, state: "REQUEST_CHANGES" },
        { id: 2, user: { login: "alice" }, state: "COMMENT" },
      ]);

      const stByBranchCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          ["pr", "status", "feature/add-feat", "--repo", fixture.repoDir],
          stByBranchCap.io,
        ),
        0,
      );
      const st1 = JSON.parse(stByBranchCap.out.join("\n")) as {
        number: number;
        checks: { passed: boolean };
        reviews: { hasUnresolvedChangesRequested: boolean; unresolvedReviewers: string[] };
      };
      assert.equal(st1.number, 7);
      assert.equal(st1.checks.passed, true);
      assert.equal(st1.reviews.hasUnresolvedChangesRequested, true);
      assert.deepEqual(st1.reviews.unresolvedReviewers, ["alice"]);

      // Pre-network: missing --confirm-human-approval fails closed
      const noApproveCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          ["pr", "merge", "7", "--verified-sha", headSha, "--repo", fixture.repoDir],
          noApproveCap.io,
        ),
        1,
      );
      assert.match(noApproveCap.out.join("\n"), /--confirm-human-approval/);

      // Pre-network: invalid/missing --verified-sha fails closed
      const badShaCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "merge",
            "7",
            "--confirm-human-approval",
            "--verified-sha",
            "abc123",
            "--repo",
            fixture.repoDir,
          ],
          badShaCap.io,
        ),
        1,
      );
      assert.match(badShaCap.out.join("\n"), /40-character hexadecimal/);

      // Gate 3 failure: unresolved changes requested
      const gateRevCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "merge",
            "7",
            "--confirm-human-approval",
            "--verified-sha",
            headSha,
            "--repo",
            fixture.repoDir,
          ],
          gateRevCap.io,
        ),
        1,
      );
      const gateRevJson = JSON.parse(gateRevCap.out.join("\n")) as {
        gates: { reviewsClear: boolean };
      };
      assert.equal(gateRevJson.gates.reviewsClear, false);

      // Alice subsequently approves -> clears unresolved REQUEST_CHANGES!
      mockGitea.state.reviewsByPr.set(7, [
        { id: 1, user: { login: "alice" }, state: "REQUEST_CHANGES" },
        { id: 2, user: { login: "alice" }, state: "APPROVED" },
      ]);

      // Gate 2 failure: pending CI check
      mockGitea.state.statusesBySha.set(headSha, {
        state: "pending",
        statuses: [{ status: "pending", context: "ci/test" }],
      });
      const gateCiCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "merge",
            "7",
            "--confirm-human-approval",
            "--verified-sha",
            headSha,
            "--repo",
            fixture.repoDir,
          ],
          gateCiCap.io,
        ),
        1,
      );
      assert.equal(JSON.parse(gateCiCap.out.join("\n")).gates.checksPassed, false);

      // CI passes
      mockGitea.state.statusesBySha.set(headSha, {
        state: "success",
        statuses: [{ status: "success", context: "ci/test" }],
      });

      // Gate 1 failure: mergeable === false
      mockGitea.state.prs[0]!.mergeable = false;
      const gateMergeableCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "merge",
            "7",
            "--confirm-human-approval",
            "--verified-sha",
            headSha,
            "--repo",
            fixture.repoDir,
          ],
          gateMergeableCap.io,
        ),
        1,
      );
      assert.equal(JSON.parse(gateMergeableCap.out.join("\n")).gates.openAndMergeable, false);
      mockGitea.state.prs[0]!.mergeable = true;

      // Gate 4 failure: headSha mismatch
      const gateShaCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "merge",
            "7",
            "--confirm-human-approval",
            "--verified-sha",
            wrongSha,
            "--repo",
            fixture.repoDir,
          ],
          gateShaCap.io,
        ),
        1,
      );
      assert.equal(JSON.parse(gateShaCap.out.join("\n")).gates.headShaMatched, false);

      // Secret redaction check when server echoes secret in error body
      mockGitea.state.forceErrorWithSecret = true;
      const leakCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(["pr", "status", "7", "--repo", fixture.repoDir], leakCap.io),
        1,
      );
      const combinedLeakOut = `${leakCap.out.join("\n")}\n${leakCap.err.join("\n")}`;
      assert.equal(combinedLeakOut.includes(TEST_GITEA_SECRET), false);
      assert.match(combinedLeakOut, /\[REDACTED\]/);
      mockGitea.state.forceErrorWithSecret = false;

      // Dry-run with all 4 gates green succeeds without mutating Gitea
      const dryMergeCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "merge",
            "7",
            "--confirm-human-approval",
            "--verified-sha",
            headSha,
            "--dry-run",
            "--repo",
            fixture.repoDir,
          ],
          dryMergeCap.io,
        ),
        0,
      );
      const dryMergeJson = JSON.parse(dryMergeCap.out.join("\n")) as {
        ok: boolean;
        dryRun: boolean;
        merged: boolean;
        gates: Record<string, boolean>;
      };
      assert.equal(dryMergeJson.ok, true);
      assert.equal(dryMergeJson.dryRun, true);
      assert.equal(dryMergeJson.merged, false);
      assert.equal(mockGitea.state.mergePayloads.length, 0);

      // Real merge succeeds and never leaks token
      const mergeCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "merge",
            "7",
            "--confirm-human-approval",
            "--verified-sha",
            headSha,
            "--repo",
            fixture.repoDir,
          ],
          mergeCap.io,
        ),
        0,
      );
      const mergeOut = `${mergeCap.out.join("\n")}\n${mergeCap.err.join("\n")}`;
      assert.equal(mergeOut.includes(TEST_GITEA_SECRET), false);
      const mergeJson = JSON.parse(mergeCap.out.join("\n")) as {
        ok: boolean;
        merged: boolean;
        strategy: string;
        deleteBranch: boolean;
      };
      assert.equal(mergeJson.ok, true);
      assert.equal(mergeJson.merged, true);
      assert.equal(mergeJson.strategy, "squash");
      assert.equal(mergeJson.deleteBranch, true);
      assert.equal(mockGitea.state.mergePayloads.length, 1);
      assert.deepEqual(mockGitea.state.mergePayloads[0]?.body, {
        Do: "squash",
        head_commit_id: headSha,
        delete_branch_after_merge: true,
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("supports GitHub provider via mocked gh CLI commandRunner (issue + pr lifecycle)", async () => {
    const fixture = createTempGitFixture("urwork-lite-gh-");
    try {
      git(fixture.repoDir, [
        "remote",
        "set-url",
        "origin",
        "https://github.com/shown1985/demo-gh.git",
      ]);
      git(fixture.repoDir, ["checkout", "-b", "feature/gh-flow"]);
      writeFileSync(join(fixture.repoDir, "app.ts"), "export const v = 1;\n", "utf8");
      git(fixture.repoDir, ["add", "app.ts"]);
      git(fixture.repoDir, ["commit", "-m", "feat: gh flow"]);
      const headSha = git(fixture.repoDir, ["rev-parse", "HEAD"]);

      const ghCalls: Array<readonly string[]> = [];
      let prCreated = false;
      const runner: LiteCommandRunner = async (bin, args, opts) => {
        if (bin === "git") {
          return defaultCommandRunner(bin, args, opts);
        }
        assert.equal(bin, "gh");
        ghCalls.push(args);
        if (args[0] === "label" && args[1] === "create") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "issue" && args[1] === "create") {
          return {
            exitCode: 0,
            stdout: "https://github.com/shown1985/demo-gh/issues/14\n",
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "list") {
          if (!prCreated) {
            return { exitCode: 0, stdout: "[]", stderr: "" };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                number: 22,
                url: "https://github.com/shown1985/demo-gh/pull/22",
                title: "feat: gh flow",
                headRefOid: headSha,
                isDraft: false,
              },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "create") {
          prCreated = true;
          return {
            exitCode: 0,
            stdout: "https://github.com/shown1985/demo-gh/pull/22\n",
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "edit") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              number: 22,
              url: "https://github.com/shown1985/demo-gh/pull/22",
              title: "feat: gh flow",
              state: "OPEN",
              mergeable: "MERGEABLE",
              headRefName: "feature/gh-flow",
              baseRefName: "main",
              headRefOid: headSha,
              statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
              reviews: [{ author: { login: "bob" }, state: "APPROVED" }],
              reviewDecision: "APPROVED",
            }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "merge") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: `Unexpected gh args: ${args.join(" ")}` };
      };

      const createIssueCap = createIo(fixture.repoDir, { commandRunner: runner });
      assert.equal(
        await runLiteCli(
          ["issue", "create", "--type", "story", "--title", "GH Story", "--repo", fixture.repoDir],
          createIssueCap.io,
        ),
        0,
      );
      assert.equal(JSON.parse(createIssueCap.out.join("\n")).issue.number, 14);

      const prOpen1 = createIo(fixture.repoDir, { commandRunner: runner });
      assert.equal(
        await runLiteCli(["pr", "open", "--repo", fixture.repoDir], prOpen1.io),
        0,
      );
      assert.equal(JSON.parse(prOpen1.out.join("\n")).action, "created");

      const prOpen2 = createIo(fixture.repoDir, { commandRunner: runner });
      assert.equal(
        await runLiteCli(["pr", "open", "--repo", fixture.repoDir, "--title", "Updated"], prOpen2.io),
        0,
      );
      assert.equal(JSON.parse(prOpen2.out.join("\n")).action, "updated");

      const prMerge = createIo(fixture.repoDir, { commandRunner: runner });
      assert.equal(
        await runLiteCli(
          [
            "pr",
            "merge",
            "22",
            "--confirm-human-approval",
            "--verified-sha",
            headSha,
            "--repo",
            fixture.repoDir,
          ],
          prMerge.io,
        ),
        0,
      );
      assert.equal(JSON.parse(prMerge.out.join("\n")).merged, true);
      assert.ok(
        ghCalls.some(
          (c) =>
            c[0] === "pr" &&
            c[1] === "merge" &&
            c.includes("--squash") &&
            c.includes("--match-head-commit") &&
            c.includes(headSha) &&
            c.includes("--delete-branch"),
        ),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("enforces Stage 1 cleanup (--stage task) safety gates and supports dry-run, --git-only, and Orca mode", async () => {
    const fixture = createTempGitFixture("urwork-lite-cleanup-task-");
    try {
      // Create feature branch and two task worktrees
      git(fixture.repoDir, ["branch", "feature/demo", "main"]);
      const task1Wt = join(fixture.root, "wt-task-1");
      const task2Wt = join(fixture.root, "wt-task-2");
      git(fixture.repoDir, ["worktree", "add", "-b", "task/demo-1", task1Wt, "feature/demo"]);
      git(fixture.repoDir, ["worktree", "add", "-b", "task/demo-2", task2Wt, "feature/demo"]);

      // Reject primary/main worktree
      const mainRefuseCap = createIo(fixture.repoDir);
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "task", "--worktree", fixture.repoDir, "--into", "feature/demo"],
          mainRefuseCap.io,
        ),
        1,
      );
      assert.match(mainRefuseCap.out.join("\n"), /primary\/main git worktree/);

      // Reject symlinked worktree
      const symWt = join(fixture.root, "wt-symlink");
      symlinkSync(task1Wt, symWt);
      const symCap = createIo(fixture.repoDir);
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "task", "--worktree", symWt, "--into", "feature/demo"],
          symCap.io,
        ),
        1,
      );
      assert.match(symCap.out.join("\n"), /symlinked worktree/);

      // Reject dirty task worktree
      writeFileSync(join(task1Wt, "dirty.txt"), "uncommitted\n", "utf8");
      const dirtyCap = createIo(fixture.repoDir);
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "task", "--worktree", task1Wt, "--into", "feature/demo"],
          dirtyCap.io,
        ),
        1,
      );
      assert.match(dirtyCap.out.join("\n"), /dirty task worktree/);

      // Commit on task/demo-1 without merging into feature/demo -> unmerged hard-refused
      git(task1Wt, ["add", "dirty.txt"]);
      git(task1Wt, ["commit", "-m", "feat: task 1 work"]);
      const unmergedCap = createIo(fixture.repoDir);
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "task", "--worktree", task1Wt, "--into", "feature/demo"],
          unmergedCap.io,
        ),
        1,
      );
      assert.match(unmergedCap.out.join("\n"), /unmerged task worktree/);

      // Merge task/demo-1 into feature/demo
      const featWt = join(fixture.root, "wt-feature");
      git(fixture.repoDir, ["worktree", "add", featWt, "feature/demo"]);
      git(featWt, ["merge", "--no-ff", "task/demo-1", "-m", "merge task 1"]);

      // Dry-run passes without deleting task1Wt
      const dryCap = createIo(fixture.repoDir);
      assert.equal(
        await runLiteCli(
          [
            "cleanup",
            "--stage",
            "task",
            "--worktree",
            task1Wt,
            "--into",
            "feature/demo",
            "--git-only",
            "--dry-run",
          ],
          dryCap.io,
        ),
        0,
      );
      assert.equal(existsSync(task1Wt), true);

      // Real --git-only removes task1Wt and deletes task/demo-1
      const gitOnlyCap = createIo(fixture.repoDir);
      assert.equal(
        await runLiteCli(
          [
            "cleanup",
            "--stage",
            "task",
            "--worktree",
            task1Wt,
            "--into",
            "feature/demo",
            "--git-only",
          ],
          gitOnlyCap.io,
        ),
        0,
      );
      assert.equal(JSON.parse(gitOnlyCap.out.join("\n")).removed, true);
      assert.equal(existsSync(task1Wt), false);
      const branches = git(fixture.repoDir, ["branch", "--list", "task/demo-1"]);
      assert.equal(branches, "");

      // Mocked Orca mode for clean merged task2Wt (task/demo-2 is at ancestor of feature/demo)
      const orcaCalls: Array<{ bin: string; args: readonly string[] }> = [];
      const orcaRunner: LiteCommandRunner = async (bin, args, opts) => {
        if (bin === "git") return defaultCommandRunner(bin, args, opts);
        orcaCalls.push({ bin, args });
        return { exitCode: 0, stdout: '{"ok":true}', stderr: "" };
      };
      const orcaCap = createIo(fixture.repoDir, { commandRunner: orcaRunner });
      assert.equal(
        await runLiteCli(
          [
            "cleanup",
            "--stage",
            "task",
            "--worktree",
            task2Wt,
            "--into",
            "feature/demo",
            "--orca-bin",
            "orca-ide",
          ],
          orcaCap.io,
        ),
        0,
      );
      assert.equal(orcaCalls.length, 1);
      assert.equal(orcaCalls[0]?.bin, "orca-ide");
      assert.deepEqual(orcaCalls[0]?.args, [
        "worktree",
        "rm",
        "--worktree",
        `path:${realpathSync(task2Wt)}`,
        "--delete-branch",
        "--json",
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("enforces Stage 2 cleanup (--stage feature) PR-merged gate, --abandoned, and --sync-main", async () => {
    mockGitea.reset();
    const fixture = createTempGitFixture("urwork-lite-cleanup-feature-");
    try {
      writeLiteConfig(fixture.repoDir, {
        forge: {
          provider: "gitea",
          baseUrl: mockGitea.baseUrl,
          repo: TEST_REPO_SLUG,
          tokenEnvVar: "GITEA_TOKEN",
        },
      });
      git(fixture.repoDir, ["add", DEFAULT_LITE_CONFIG_FILENAME]);
      git(fixture.repoDir, ["commit", "-m", "chore: lite config"]);
      git(fixture.repoDir, ["push", "origin", "main"]);

      const env = { ...process.env, GITEA_TOKEN: TEST_GITEA_SECRET };

      const featWt = join(fixture.root, "wt-feat-merged");
      git(fixture.repoDir, ["worktree", "add", "-b", "feature/merged-pr", featWt, "main"]);
      writeFileSync(join(featWt, "feat.ts"), "export const ok = true;\n", "utf8");
      git(featWt, ["add", "feat.ts"]);
      git(featWt, ["commit", "-m", "feat: implemented"]);
      const featSha = git(featWt, ["rev-parse", "HEAD"]);

      mockGitea.state.prs.push({
        number: 12,
        title: "Merged PR",
        body: "",
        state: "open",
        merged: false,
        merged_at: null,
        mergeable: true,
        html_url: `http://mock.gitea/${TEST_REPO_SLUG}/pulls/12`,
        head: { ref: "feature/merged-pr", sha: featSha },
        base: { ref: "main" },
      });

      // PR still open -> hard-refused
      const openCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "feature", "--worktree", featWt, "--pr", "12", "--git-only"],
          openCap.io,
        ),
        1,
      );
      assert.match(openCap.out.join("\n"), /is 'open' \(must be 'merged'/);

      // Mark PR merged on Gitea, but make worktree dirty -> hard-refused
      mockGitea.state.prs[0]!.state = "closed";
      mockGitea.state.prs[0]!.merged = true;
      mockGitea.state.prs[0]!.merged_at = "2026-01-01T00:00:00Z";
      writeFileSync(join(featWt, "stray.tmp"), "dirty\n", "utf8");

      const dirtyCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "feature", "--worktree", featWt, "--pr", "12", "--git-only"],
          dirtyCap.io,
        ),
        1,
      );
      assert.match(dirtyCap.out.join("\n"), /dirty feature worktree/);
      rmSync(join(featWt, "stray.tmp"));

      // Push a new commit to origin/main to verify --sync-main fast-forwards main
      const remoteUpdater = join(fixture.root, "remote-updater");
      git(fixture.root, ["clone", fixture.bareDir, remoteUpdater]);
      git(remoteUpdater, ["checkout", "main"]);
      writeFileSync(join(remoteUpdater, "MERGED.md"), "squashed\n", "utf8");
      git(remoteUpdater, ["add", "MERGED.md"]);
      git(remoteUpdater, ["commit", "-m", "feat: squashed PR #12"]);
      git(remoteUpdater, ["push", "origin", "main"]);

      // Dry-run succeeds with mainSyncHint
      const dryFeatCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "cleanup",
            "--stage",
            "feature",
            "--worktree",
            featWt,
            "--git-only",
            "--dry-run",
          ],
          dryFeatCap.io,
        ),
        0,
      );
      const dryFeatJson = JSON.parse(dryFeatCap.out.join("\n")) as {
        ok: boolean;
        dryRun: boolean;
        mainSyncHint: string;
      };
      assert.equal(dryFeatJson.ok, true);
      assert.equal(dryFeatJson.dryRun, true);
      assert.match(dryFeatJson.mainSyncHint, /pull --ff-only/);
      assert.equal(existsSync(featWt), true);

      // Real cleanup + --sync-main removes feature worktree, deletes branch, and pulls main
      const realFeatCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          [
            "cleanup",
            "--stage",
            "feature",
            "--worktree",
            featWt,
            "--pr",
            "12",
            "--git-only",
            "--sync-main",
          ],
          realFeatCap.io,
        ),
        0,
      );
      const realFeatJson = JSON.parse(realFeatCap.out.join("\n")) as {
        ok: boolean;
        removed: boolean;
        mainSynced: boolean;
      };
      assert.equal(realFeatJson.ok, true);
      assert.equal(realFeatJson.removed, true);
      assert.equal(realFeatJson.mainSynced, true);
      assert.equal(existsSync(featWt), false);
      assert.equal(existsSync(join(fixture.repoDir, "MERGED.md")), true);

      // Abandoned feature worktree bypasses PR check cleanly
      const abandonedWt = join(fixture.root, "wt-feat-abandoned");
      git(fixture.repoDir, ["worktree", "add", "-b", "feature/abandoned-exp", abandonedWt, "main"]);
      writeFileSync(join(abandonedWt, "exp.ts"), "export const exp = 1;\n", "utf8");
      git(abandonedWt, ["add", "exp.ts"]);
      git(abandonedWt, ["commit", "-m", "wip: experiment"]);

      const abandonedCap = createIo(fixture.repoDir, { env: { PATH: process.env["PATH"] } });
      assert.equal(
        await runLiteCli(
          [
            "cleanup",
            "--stage",
            "feature",
            "--worktree",
            abandonedWt,
            "--abandoned",
            "--git-only",
          ],
          abandonedCap.io,
        ),
        0,
      );
      const abandonedJson = JSON.parse(abandonedCap.out.join("\n")) as {
        ok: boolean;
        removed: boolean;
        abandoned: boolean;
      };
      assert.equal(abandonedJson.ok, true);
      assert.equal(abandonedJson.removed, true);
      assert.equal(abandonedJson.abandoned, true);
      assert.equal(existsSync(abandonedWt), false);
      assert.equal(git(fixture.repoDir, ["branch", "--list", "feature/abandoned-exp"]), "");
    } finally {
      fixture.cleanup();
    }
  });

  it("M1 regression: binds feature cleanup PR gate to worktree branch and HEAD SHA/ancestry", async () => {
    mockGitea.reset();
    const fixture = createTempGitFixture("urwork-lite-m1-feature-binding-");
    try {
      writeLiteConfig(fixture.repoDir, {
        forge: {
          provider: "gitea",
          baseUrl: mockGitea.baseUrl,
          repo: TEST_REPO_SLUG,
          tokenEnvVar: "GITEA_TOKEN",
        },
      });
      git(fixture.repoDir, ["add", DEFAULT_LITE_CONFIG_FILENAME]);
      git(fixture.repoDir, ["commit", "-m", "chore: lite config"]);
      git(fixture.repoDir, ["push", "origin", "main"]);

      const env = { ...process.env, GITEA_TOKEN: TEST_GITEA_SECRET };

      const featWt = join(fixture.root, "wt-feature-demo");
      git(fixture.repoDir, ["worktree", "add", "-b", "feature/demo", featWt, "main"]);
      writeFileSync(join(featWt, "work1.ts"), "export const step = 1;\n", "utf8");
      git(featWt, ["add", "work1.ts"]);
      git(featWt, ["commit", "-m", "feat: commit 1"]);
      const sha1 = git(featWt, ["rev-parse", "HEAD"]);

      // M1 Repro 1: unrelated merged PR on 'feature/other' passed via --pr must be refused
      mockGitea.state.prs.push({
        number: 41,
        title: "Unrelated merged PR",
        body: "",
        state: "closed",
        merged: true,
        merged_at: "2026-01-01T00:00:00Z",
        mergeable: false,
        html_url: `http://mock.gitea/${TEST_REPO_SLUG}/pulls/41`,
        head: { ref: "feature/other", sha: sha1 },
        base: { ref: "main" },
      });

      const wrongBranchCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "feature", "--worktree", featWt, "--pr", "41", "--git-only"],
          wrongBranchCap.io,
        ),
        1,
      );
      const wrongBranchJson = JSON.parse(wrongBranchCap.out.join("\n")) as {
        ok: boolean;
        error: string;
        gates: { prMergedOrAbandoned: boolean };
      };
      assert.equal(wrongBranchJson.ok, false);
      assert.equal(wrongBranchJson.gates.prMergedOrAbandoned, false);
      assert.match(
        wrongBranchJson.error,
        /merged PR #41 head branch 'feature\/other' does not match worktree branch 'feature\/demo'/,
      );
      assert.equal(existsSync(featWt), true);
      assert.notEqual(git(fixture.repoDir, ["branch", "--list", "feature/demo"]), "");

      // M1 Repro 2: PR for 'feature/demo' was merged at sha1, then a new local commit sha2 is added
      mockGitea.state.prs.push({
        number: 42,
        title: "Demo PR merged at sha1",
        body: "",
        state: "closed",
        merged: true,
        merged_at: "2026-01-02T00:00:00Z",
        mergeable: false,
        html_url: `http://mock.gitea/${TEST_REPO_SLUG}/pulls/42`,
        head: { ref: "feature/demo", sha: sha1 },
        base: { ref: "main" },
      });

      writeFileSync(join(featWt, "work2.ts"), "export const step = 2;\n", "utf8");
      git(featWt, ["add", "work2.ts"]);
      git(featWt, ["commit", "-m", "feat: unmerged local commit 2"]);
      const sha2 = git(featWt, ["rev-parse", "HEAD"]);
      assert.notEqual(sha2, sha1);

      const unmergedHeadCap = createIo(fixture.repoDir, { env });
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "feature", "--worktree", featWt, "--git-only"],
          unmergedHeadCap.io,
        ),
        1,
      );
      const unmergedHeadJson = JSON.parse(unmergedHeadCap.out.join("\n")) as {
        ok: boolean;
        error: string;
        gates: { prMergedOrAbandoned: boolean };
      };
      assert.equal(unmergedHeadJson.ok, false);
      assert.equal(unmergedHeadJson.gates.prMergedOrAbandoned, false);
      assert.match(
        unmergedHeadJson.error,
        new RegExp(`local commit ${sha2} is not contained in merged PR #42 head ${sha1}`),
      );
      assert.equal(existsSync(featWt), true);
      assert.equal(git(featWt, ["rev-parse", "HEAD"]), sha2);
      assert.notEqual(git(fixture.repoDir, ["branch", "--list", "feature/demo"]), "");

      // Explicit --abandoned cleans cleanly when discarding unmerged local commits
      const abandonedCap = createIo(fixture.repoDir, { env: { PATH: process.env["PATH"] } });
      assert.equal(
        await runLiteCli(
          ["cleanup", "--stage", "feature", "--worktree", featWt, "--abandoned", "--git-only"],
          abandonedCap.io,
        ),
        0,
      );
      const abandonedJson = JSON.parse(abandonedCap.out.join("\n")) as {
        ok: boolean;
        removed: boolean;
        abandoned: boolean;
      };
      assert.equal(abandonedJson.ok, true);
      assert.equal(abandonedJson.removed, true);
      assert.equal(abandonedJson.abandoned, true);
      assert.equal(existsSync(featWt), false);
      assert.equal(git(fixture.repoDir, ["branch", "--list", "feature/demo"]), "");
    } finally {
      fixture.cleanup();
    }
  });

  it("M2 regression: redacts token-only and scheme URL userinfo without breaking SCP remotes", async () => {
    // Direct unit checks on redactSecrets
    assert.equal(
      redactSecrets("https://SuperSecretTok3n_XYZ987@gitea.example/sub/o/r.git", []),
      "https://[REDACTED]@gitea.example/sub/o/r.git",
    );
    assert.equal(
      redactSecrets("https://oauth2:SuperSecret@gitea.example/o/r.git", []),
      "https://[REDACTED]@gitea.example/o/r.git",
    );
    assert.equal(
      redactSecrets("http://user:pass@localhost:13000/o/r.git", []),
      "http://[REDACTED]@localhost:13000/o/r.git",
    );
    assert.equal(
      redactSecrets("http://TokenOnly_123@localhost:13000/o/r.git", []),
      "http://[REDACTED]@localhost:13000/o/r.git",
    );
    assert.equal(
      redactSecrets("ssh://secretuser@host:2222/o/r.git", []),
      "ssh://[REDACTED]@host:2222/o/r.git",
    );
    assert.equal(
      redactSecrets("git@github.com:o/r.git", []),
      "git@github.com:o/r.git",
    );

    // End-to-end CLI repro: unparseable origin remote with token-only userinfo never leaks secret
    const fixture = createTempGitFixture("urwork-lite-m2-redact-");
    try {
      git(fixture.repoDir, [
        "remote",
        "set-url",
        "origin",
        "https://SuperSecretTok3n_XYZ987@gitea.example/sub/o/r.git",
      ]);

      const cap = createIo(fixture.repoDir, { env: { PATH: process.env["PATH"] } });
      assert.equal(
        await runLiteCli(["issue", "list", "--repo", fixture.repoDir], cap.io),
        1,
      );
      const combined = `${cap.out.join("\n")}\n${cap.err.join("\n")}`;
      assert.equal(combined.includes("SuperSecretTok3n_XYZ987"), false);
      assert.equal(combined.includes("[REDACTED]@gitea.example"), true);
    } finally {
      fixture.cleanup();
    }
  });

  it("L1 regression: rejects self-target --into (same task branch, refs/heads/<branch>, and HEAD)", async () => {
    const fixture = createTempGitFixture("urwork-lite-l1-self-into-");
    try {
      git(fixture.repoDir, ["branch", "feature/demo", "main"]);
      const taskWt = join(fixture.root, "wt-task-self");
      git(fixture.repoDir, ["worktree", "add", "-b", "task/self-check", taskWt, "feature/demo"]);
      writeFileSync(join(taskWt, "unmerged.ts"), "export const x = 42;\n", "utf8");
      git(taskWt, ["add", "unmerged.ts"]);
      git(taskWt, ["commit", "-m", "feat: unmerged task work"]);

      for (const badInto of ["task/self-check", "refs/heads/task/self-check", "HEAD"]) {
        const cap = createIo(fixture.repoDir);
        assert.equal(
          await runLiteCli(
            ["cleanup", "--stage", "task", "--worktree", taskWt, "--into", badInto, "--git-only"],
            cap.io,
          ),
          1,
        );
        assert.match(
          cap.out.join("\n"),
          /Target --into branch '.*' cannot be the task worktree's own branch/,
        );
        assert.equal(existsSync(taskWt), true);
        assert.notEqual(git(fixture.repoDir, ["branch", "--list", "task/self-check"]), "");
      }
    } finally {
      fixture.cleanup();
    }
  });
});
