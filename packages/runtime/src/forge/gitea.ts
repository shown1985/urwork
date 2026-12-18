import {
  URWORK_FORGE_ROLE_PRINCIPALS,
  type BotPrincipal,
  type ForgeAdapter,
  type ForgeInlineComment,
  type ForgeLabelSpec,
  type ForgeMilestoneSpec,
  type ForgeRolePrincipalSpec,
  type ReviewVerdict,
} from "@urwork/core";

export const STANDARD_URWORK_LABELS: readonly ForgeLabelSpec[] = [
  { name: "quadrant:Q1", color: "d93f0b", description: "In-scope rework / FAT rejection" },
  { name: "quadrant:Q2", color: "0075ca", description: "Active sprint feature or immediate CR" },
  { name: "quadrant:Q3", color: "b60205", description: "Production hotfix" },
  { name: "quadrant:Q4", color: "cfd3d7", description: "Unscheduled product backlog" },
  { name: "track:0", color: "b60205", description: "Track 0 Hotfix emergency track" },
  { name: "track:l0", color: "0e8a16", description: "Track L0 single-file 0-token gate" },
  { name: "track:1", color: "1d76db", description: "Track 1 fast-track (<=3 files, no contract break)" },
  { name: "track:2", color: "5319e7", description: "Track 2 standard Scrum / contract freeze" },
  { name: "scale:batch", color: "fbca04", description: "Batch deterministic script pipeline" },
  { name: "rework", color: "e99695", description: "Returned from FAT or review" },
  { name: "unblock", color: "f9d0c4", description: "Tier-2 surgical unblock applied" },
  { name: "conflict-quarantined", color: "000000", description: "Isolated from throwaway fat rebuild due to merge conflict" },
  { name: "type:hotfix", color: "b60205", description: "Scrum Hotfix (urgent production repair)" },
  { name: "type:bug", color: "d73a4a", description: "Scrum Bug (reproducible defect fix)" },
  { name: "type:story", color: "0075ca", description: "Scrum User Story (Given-When-Then AC)" },
  { name: "type:epic", color: "5319e7", description: "Scrum Epic (multi-story capability)" },
  { name: "sprint-0", color: "0e8a16", description: "On-demand Sprint 0 foundation / contract freeze" },
];

export function defaultUrworkMilestones(
  activeRelease = "Release v0.1 (Active)",
): readonly ForgeMilestoneSpec[] {
  return [
    {
      title: "Unscheduled (Product Backlog)",
      description: "Rolling intake pool for Q4 ideas and non-urgent backlog items.",
      state: "open",
    },
    {
      title: "Future",
      description: "Scheduled candidate bucket for subsequent milestones.",
      state: "open",
    },
    {
      title: activeRelease,
      description: "Active milestone locked after Gate 0.",
      state: "open",
    },
  ];
}

export interface GiteaForgeOptions {
  readonly baseUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly token: string;
  readonly principalTokens?: Readonly<Record<string, string>>;
}

interface GiteaLabel {
  readonly id: number;
  readonly name: string;
}

interface GiteaMilestone {
  readonly id: number;
  readonly title: string;
}

interface GiteaIssueOrPrResponse {
  readonly id: number;
  readonly number: number;
  readonly html_url: string;
}

interface GiteaPullRequestDetailsResponse {
  readonly number: number;
  readonly state: string;
  readonly head?: { readonly sha?: string; readonly ref?: string };
  readonly base?: { readonly sha?: string; readonly ref?: string };
}

export interface ForgePullRequestInfo {
  readonly number: number;
  readonly state: string;
  readonly headSha: string;
  readonly headBranch: string;
  readonly baseBranch: string;
}

/**
 * Zero-dependency Gitea ForgeAdapter built on Node 24 native fetch.
 * Supports multi-principal Bot PAT routing for authentic cross-family reviews.
 */
export class GiteaForgeAdapter implements ForgeAdapter {
  readonly name = "gitea";
  private readonly baseUrl: string;
  private readonly owner: string;
  private readonly repo: string;
  private readonly token: string;
  private readonly principalTokens: Readonly<Record<string, string>>;

  constructor(opts: GiteaForgeOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.token = opts.token;
    this.principalTokens = opts.principalTokens ?? {};
  }

  private resolveToken(principal?: BotPrincipal): string {
    if (principal) {
      const byUsername =
        principal.forgeUsername && this.principalTokens[principal.forgeUsername];
      if (byUsername) return byUsername;
      const byId = this.principalTokens[principal.id];
      if (byId) return byId;
    }
    return this.token;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    principal?: BotPrincipal,
  ): Promise<T> {
    const token = this.resolveToken(principal);
    const url = `${this.baseUrl}/api/v1${path}`;
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `token ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(
        `Gitea API ${method} ${path} failed (${res.status}): ${errBody}`,
      );
    }

    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  }

  private repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  async healthCheck(): Promise<{ readonly version: string }> {
    return this.request<{ readonly version: string }>("GET", "/version");
  }

  async getAuthenticatedUser(principal?: BotPrincipal): Promise<{
    readonly login: string;
    readonly isAdmin: boolean;
  }> {
    const user = await this.request<{
      readonly login: string;
      readonly username?: string;
      readonly is_admin?: boolean;
    }>("GET", "/user", undefined, principal);
    return {
      login: user.login || user.username || "",
      isAdmin: Boolean(user.is_admin),
    };
  }

  async ensureRepository(
    opts: {
      readonly description?: string;
      readonly privateRepo?: boolean;
      readonly autoInit?: boolean;
    } = {},
  ): Promise<{
    readonly owner: string;
    readonly name: string;
    readonly htmlUrl: string;
    readonly cloneUrl: string;
    readonly created: boolean;
  }> {
    interface GiteaRepoPayload {
      readonly name: string;
      readonly html_url: string;
      readonly clone_url: string;
      readonly owner?: { readonly login?: string };
    }

    const getUrl = `${this.baseUrl}/api/v1${this.repoPath("")}`;
    const checkRes = await fetch(getUrl, {
      method: "GET",
      headers: {
        Authorization: `token ${this.token}`,
        Accept: "application/json",
      },
    });
    if (checkRes.ok) {
      const existing = (await checkRes.json()) as GiteaRepoPayload;
      return {
        owner: existing.owner?.login ?? this.owner,
        name: existing.name,
        htmlUrl: existing.html_url,
        cloneUrl: existing.clone_url,
        created: false,
      };
    }
    if (checkRes.status !== 404) {
      const errText = await checkRes.text();
      throw new Error(
        `Gitea API GET ${this.repoPath("")} failed (${checkRes.status}): ${errText}`,
      );
    }

    const me = await this.getAuthenticatedUser();
    const createBody = {
      name: this.repo,
      description: opts.description ?? "Managed by urwork PMO-as-Code",
      private: opts.privateRepo ?? false,
      auto_init: opts.autoInit ?? false,
      default_branch: "main",
    };

    const createPath =
      me.login.toLowerCase() === this.owner.toLowerCase()
        ? "/user/repos"
        : me.isAdmin
          ? `/admin/users/${encodeURIComponent(this.owner)}/repos`
          : `/orgs/${encodeURIComponent(this.owner)}/repos`;

    const created = await this.request<GiteaRepoPayload>(
      "POST",
      createPath,
      createBody,
    );
    return {
      owner: created.owner?.login ?? this.owner,
      name: created.name,
      htmlUrl: created.html_url,
      cloneUrl: created.clone_url,
      created: true,
    };
  }

  async ensureCollaborator(
    username: string,
    permission: "read" | "write" | "admin",
  ): Promise<void> {
    if (username.trim().toLowerCase() === this.owner.trim().toLowerCase()) {
      return;
    }
    await this.request(
      "PUT",
      this.repoPath(`/collaborators/${encodeURIComponent(username.trim())}`),
      { permission },
    );
  }

  async ensureRoleCollaborators(
    roles: readonly ForgeRolePrincipalSpec[] = URWORK_FORGE_ROLE_PRINCIPALS,
  ): Promise<readonly { readonly username: string; readonly permission: "read" | "write" }[]> {
    const granted: { readonly username: string; readonly permission: "read" | "write" }[] = [];
    for (const spec of roles) {
      await this.ensureCollaborator(spec.username, spec.repoPermission);
      granted.push({ username: spec.username, permission: spec.repoPermission });
    }
    return granted;
  }

  async listLabels(): Promise<readonly GiteaLabel[]> {
    return this.request<readonly GiteaLabel[]>(
      "GET",
      this.repoPath("/labels?limit=100"),
    );
  }

  async ensureLabels(labels: readonly ForgeLabelSpec[]): Promise<void> {
    const existing = await this.listLabels();
    const existingNames = new Set(existing.map((l) => l.name));

    for (const label of labels) {
      if (existingNames.has(label.name)) continue;
      await this.request("POST", this.repoPath("/labels"), {
        name: label.name,
        color: label.color.startsWith("#") ? label.color : `#${label.color}`,
        description: label.description ?? "",
      });
    }
  }

  async listMilestones(): Promise<readonly GiteaMilestone[]> {
    return this.request<readonly GiteaMilestone[]>(
      "GET",
      this.repoPath("/milestones?state=all&limit=100"),
    );
  }

  async ensureMilestones(
    milestones: readonly ForgeMilestoneSpec[],
  ): Promise<readonly { readonly id: string; readonly title: string }[]> {
    const existing = await this.listMilestones();
    const byTitle = new Map<string, GiteaMilestone>(
      existing.map((m) => [m.title, m]),
    );

    for (const milestone of milestones) {
      if (byTitle.has(milestone.title)) continue;
      const created = await this.request<GiteaMilestone>(
        "POST",
        this.repoPath("/milestones"),
        {
          title: milestone.title,
          description: milestone.description ?? "",
          state: milestone.state ?? "open",
        },
      );
      byTitle.set(created.title, created);
    }

    return Array.from(byTitle.values()).map((m) => ({
      id: String(m.id),
      title: m.title,
    }));
  }

  private async resolveLabelIds(
    names: readonly string[] | undefined,
  ): Promise<number[] | undefined> {
    if (!names || names.length === 0) return undefined;
    const labels = await this.listLabels();
    const byName = new Map(labels.map((l) => [l.name, l.id]));
    const ids = names
      .map((name) => byName.get(name))
      .filter((id): id is number => id !== undefined);
    return ids.length > 0 ? ids : undefined;
  }

  private async resolveMilestoneId(
    title: string | undefined,
  ): Promise<number | undefined> {
    if (!title) return undefined;
    const milestones = await this.listMilestones();
    return milestones.find((m) => m.title === title)?.id;
  }

  async createIssue(opts: {
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
    readonly milestoneTitle?: string;
    readonly principal?: BotPrincipal;
  }): Promise<{ readonly id: string; readonly number: number; readonly url: string }> {
    const labelIds = await this.resolveLabelIds(opts.labels);
    const milestoneId = await this.resolveMilestoneId(opts.milestoneTitle);

    const created = await this.request<GiteaIssueOrPrResponse>(
      "POST",
      this.repoPath("/issues"),
      {
        title: opts.title,
        body: opts.body,
        ...(labelIds ? { labels: labelIds } : {}),
        ...(milestoneId !== undefined ? { milestone: milestoneId } : {}),
      },
      opts.principal,
    );

    return {
      id: String(created.id),
      number: created.number,
      url: created.html_url,
    };
  }

  async postComment(
    issueOrPrNumber: string | number,
    body: string,
    principal?: BotPrincipal,
  ): Promise<void> {
    await this.request(
      "POST",
      this.repoPath(`/issues/${issueOrPrNumber}/comments`),
      { body },
      principal,
    );
  }

  async createPullRequest(opts: {
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
    readonly milestoneTitle?: string;
    readonly principal?: BotPrincipal;
  }): Promise<{ readonly id: string; readonly number: number; readonly url: string }> {
    const labelIds = await this.resolveLabelIds(opts.labels);
    const milestoneId = await this.resolveMilestoneId(opts.milestoneTitle);

    const payload = {
      head: opts.sourceBranch,
      base: opts.targetBranch,
      title: opts.title,
      body: opts.body,
      ...(labelIds ? { labels: labelIds } : {}),
      ...(milestoneId !== undefined ? { milestone: milestoneId } : {}),
    };

    let created: GiteaIssueOrPrResponse | undefined;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        created = await this.request<GiteaIssueOrPrResponse>(
          "POST",
          this.repoPath("/pulls"),
          payload,
          opts.principal,
        );
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Gitea indexes newly pushed branches asynchronously in its post-receive queue (~200-800ms).
        if (attempt < 5 && msg.includes("(404)")) {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    if (!created) {
      throw new Error(`Failed to create pull request for '${opts.sourceBranch}'`);
    }

    return {
      id: String(created.id),
      number: created.number,
      url: created.html_url,
    };
  }

  async getPullRequest(prNumber: number): Promise<ForgePullRequestInfo> {
    const pr = await this.request<GiteaPullRequestDetailsResponse>(
      "GET",
      this.repoPath(`/pulls/${prNumber}`),
    );
    const headSha = pr.head?.sha?.trim();
    if (!headSha) {
      throw new Error(`Gitea PR #${prNumber} response missing head.sha`);
    }
    return {
      number: pr.number,
      state: pr.state,
      headSha,
      headBranch: pr.head?.ref ?? "",
      baseBranch: pr.base?.ref ?? "",
    };
  }

  async submitReview(opts: {
    readonly prNumber: number;
    readonly verdict: ReviewVerdict;
    readonly body: string;
    readonly comments?: readonly ForgeInlineComment[];
    readonly principal?: BotPrincipal;
  }): Promise<{ readonly id: string }> {
    const event = opts.verdict === "PASS" ? "APPROVED" : "REQUEST_CHANGES";
    const mappedComments = opts.comments?.map((c) => ({
      path: c.path,
      new_position: c.line,
      body: c.body,
    }));

    const created = await this.request<{ readonly id: number }>(
      "POST",
      this.repoPath(`/pulls/${opts.prNumber}/reviews`),
      {
        event,
        body: opts.body,
        ...(mappedComments && mappedComments.length > 0
          ? { comments: mappedComments }
          : {}),
      },
      opts.principal,
    );

    return { id: String(created.id) };
  }
}
