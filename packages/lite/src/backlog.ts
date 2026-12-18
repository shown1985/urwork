export interface LiteBacklogTask {
  readonly id: string;
  readonly title: string;
  readonly files: readonly string[];
  readonly acceptance: readonly string[];
  readonly verifyCmd: string;
  readonly dependsOn?: readonly string[];
  readonly notes?: string;
}

export interface LiteBacklogPlan {
  readonly schemaVersion: "0.1";
  readonly feature: string;
  readonly designDoc?: string;
  readonly contractsDoc?: string;
  readonly nonGoals?: readonly string[];
  readonly tasks: readonly LiteBacklogTask[];
}

export interface LiteWave {
  readonly wave: number;
  readonly taskIds: readonly string[];
  readonly files: readonly string[];
}

export interface LiteExecutionBatch {
  readonly wave: number;
  readonly batch: number;
  readonly taskIds: readonly string[];
}

export interface LiteBacklogValidationResult {
  readonly valid: boolean;
  readonly feature?: string;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly waves: readonly LiteWave[];
  readonly executionBatches: readonly LiteExecutionBatch[];
}

const FEATURE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TASK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function normalizeRepoPattern(pattern: string): {
  readonly normalized?: string;
  readonly error?: string;
} {
  if (typeof pattern !== "string") {
    return { error: "pattern must be a string" };
  }
  if (pattern.includes("\0")) {
    return { error: "pattern must not contain NUL bytes" };
  }
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    return { error: "pattern must be a non-empty relative path" };
  }

  let posix = trimmed.replaceAll("\\", "/");
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    return { error: `absolute path is forbidden: '${pattern}'` };
  }

  const isDir = posix.endsWith("/");
  posix = posix.replace(/\/{2,}/g, "/");
  while (posix.startsWith("./")) {
    posix = posix.slice(2);
  }
  while (posix.endsWith("/") && posix.length > 1) {
    posix = posix.slice(0, -1);
  }

  if (posix.length === 0 || posix === "." || posix === "/") {
    return { error: `pattern must reference a path inside the repository: '${pattern}'` };
  }

  const rawSegments = posix.split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment.length === 0) {
      continue;
    }
    if (segment === ".." || segment === ".") {
      return { error: `path traversal or dot segment is forbidden: '${pattern}'` };
    }
    if (segment === "**" && segments[segments.length - 1] === "**") {
      continue;
    }
    segments.push(segment);
  }

  if (segments.length === 0) {
    return { error: `pattern must reference a path inside the repository: '${pattern}'` };
  }

  if (segments[0]?.toLowerCase() === ".git") {
    return { error: `modifying '.git' paths is forbidden: '${pattern}'` };
  }

  if (isDir && segments[segments.length - 1] !== "**") {
    segments.push("**");
  }

  return { normalized: segments.join("/") };
}

function hasConservativeGlobSyntax(segment: string): boolean {
  return (
    segment.includes("[") ||
    segment.includes("]") ||
    segment.includes("{") ||
    segment.includes("}")
  );
}

function hasSimpleGlobMeta(segment: string): boolean {
  return segment.includes("*") || segment.includes("?");
}

/**
 * Exact intersection emptiness check for two single-segment glob patterns
 * containing literals, `*` (0+ chars), and `?` (1 char).
 * Conservative fail-closed (`true`) for bracket/brace expressions inside the same segment.
 */
function segmentsCanIntersect(segA: string, segB: string): boolean {
  if (hasConservativeGlobSyntax(segA) || hasConservativeGlobSyntax(segB)) {
    return true;
  }
  if (!hasSimpleGlobMeta(segA) && !hasSimpleGlobMeta(segB)) {
    return segA === segB;
  }

  const n = segA.length;
  const m = segB.length;
  const dp: boolean[][] = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m + 1 }, () => false),
  );
  const lastRow = dp[n];
  if (lastRow !== undefined) {
    lastRow[m] = true;
  }

  for (let i = n; i >= 0; i -= 1) {
    const row = dp[i];
    if (row === undefined) continue;
    for (let j = m; j >= 0; j -= 1) {
      if (i === n && j === m) continue;
      const chA = i < n ? segA[i] : undefined;
      const chB = j < m ? segB[j] : undefined;

      if (chA === "*" && chB === "*") {
        row[j] = Boolean(dp[i + 1]?.[j] || row[j + 1]);
      } else if (chA === "*") {
        row[j] = Boolean(dp[i + 1]?.[j] || (j < m && row[j + 1]));
      } else if (chB === "*") {
        row[j] = Boolean(row[j + 1] || (i < n && dp[i + 1]?.[j]));
      } else if (chA !== undefined && chB !== undefined) {
        if (chA === "?" || chB === "?" || chA === chB) {
          row[j] = Boolean(dp[i + 1]?.[j + 1]);
        }
      }
    }
  }

  return Boolean(dp[0]?.[0]);
}

function pathsCanIntersect(
  segsA: readonly string[],
  segsB: readonly string[],
): boolean {
  const n = segsA.length;
  const m = segsB.length;
  const dp: boolean[][] = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m + 1 }, () => false),
  );
  const lastRow = dp[n];
  if (lastRow !== undefined) {
    lastRow[m] = true;
  }

  for (let i = n; i >= 0; i -= 1) {
    const row = dp[i];
    if (row === undefined) continue;
    for (let j = m; j >= 0; j -= 1) {
      if (i === n && j === m) continue;
      const segA = i < n ? segsA[i] : undefined;
      const segB = j < m ? segsB[j] : undefined;

      if (segA === "**" && segB === "**") {
        row[j] = Boolean(dp[i + 1]?.[j] || row[j + 1]);
      } else if (segA === "**") {
        row[j] = Boolean(dp[i + 1]?.[j] || (j < m && row[j + 1]));
      } else if (segB === "**") {
        row[j] = Boolean(row[j + 1] || (i < n && dp[i + 1]?.[j]));
      } else if (segA !== undefined && segB !== undefined) {
        if (segmentsCanIntersect(segA, segB)) {
          row[j] = Boolean(dp[i + 1]?.[j + 1]);
        }
      }
    }
  }

  return Boolean(dp[0]?.[0]);
}

function hasCrossSegmentBrace(pattern: string): boolean {
  let depth = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth < 0) {
        return true;
      }
    } else if (ch === "/" && depth > 0) {
      return true;
    }
  }
  return depth !== 0;
}

function collapseCrossSegmentBraces(
  normPattern: string,
  segments: readonly string[],
): readonly string[] {
  if (!hasCrossSegmentBrace(normPattern)) {
    return segments;
  }
  const firstBraceIdx = segments.findIndex(
    (seg) => seg.includes("{") || seg.includes("}"),
  );
  if (firstBraceIdx === -1) {
    return ["**"];
  }
  return [...segments.slice(0, firstBraceIdx), "**"];
}

export function patternsCanOverlap(patternA: string, patternB: string): boolean {
  const normA = normalizeRepoPattern(patternA);
  const normB = normalizeRepoPattern(patternB);
  if (normA.normalized === undefined || normB.normalized === undefined) {
    return false;
  }
  const segsA = collapseCrossSegmentBraces(
    normA.normalized,
    normA.normalized.split("/"),
  );
  const segsB = collapseCrossSegmentBraces(
    normB.normalized,
    normB.normalized.split("/"),
  );
  return pathsCanIntersect(segsA, segsB);
}

interface ParsedTask {
  readonly id: string;
  readonly files: readonly string[];
  readonly dependsOn: readonly string[];
}

export function validateAndPlanBacklog(
  raw: unknown,
  opts?: { readonly maxParallelWorkers?: number },
): LiteBacklogValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  let maxParallelWorkers = 4;
  if (opts?.maxParallelWorkers !== undefined) {
    const requested = opts.maxParallelWorkers;
    if (
      typeof requested !== "number" ||
      !Number.isInteger(requested) ||
      requested < 1 ||
      requested > 8
    ) {
      errors.push("Option 'maxParallelWorkers' must be an integer between 1 and 8");
    } else {
      maxParallelWorkers = requested;
    }
  }

  if (!isPlainObject(raw)) {
    return {
      valid: false,
      errors: [...errors, "Backlog root must be a plain JSON object"],
      warnings,
      waves: [],
      executionBatches: [],
    };
  }

  if (raw["schemaVersion"] !== "0.1") {
    errors.push(
      `Unsupported or missing schemaVersion: expected "0.1", received ${JSON.stringify(raw["schemaVersion"])}`,
    );
  }

  let feature: string | undefined;
  const rawFeature = raw["feature"];
  if (typeof rawFeature !== "string" || !FEATURE_SLUG_RE.test(rawFeature)) {
    errors.push(
      "Field 'feature' must be a lowercase slug matching /^[a-z0-9][a-z0-9_-]{0,63}$/",
    );
  } else {
    feature = rawFeature;
  }

  for (const docField of ["designDoc", "contractsDoc"] as const) {
    const rawDoc = raw[docField];
    if (rawDoc !== undefined) {
      if (typeof rawDoc !== "string") {
        errors.push(`Field '${docField}' must be a string when provided`);
      } else {
        const normalized = normalizeRepoPattern(rawDoc);
        if (normalized.error !== undefined) {
          errors.push(`Field '${docField}' is invalid: ${normalized.error}`);
        }
      }
    }
  }

  const rawNonGoals = raw["nonGoals"];
  if (rawNonGoals !== undefined) {
    if (!Array.isArray(rawNonGoals)) {
      errors.push("Field 'nonGoals' must be an array of non-empty strings when provided");
    } else {
      for (let i = 0; i < rawNonGoals.length; i += 1) {
        if (!isNonEmptyString(rawNonGoals[i])) {
          errors.push(`Field 'nonGoals[${i}]' must be a non-empty string`);
        }
      }
    }
  }

  const rawTasks = raw["tasks"];
  const parsedTasks: ParsedTask[] = [];
  const taskById = new Map<string, ParsedTask>();

  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    errors.push("Field 'tasks' must be a non-empty array");
  } else {
    for (let idx = 0; idx < rawTasks.length; idx += 1) {
      const entry = rawTasks[idx];
      if (!isPlainObject(entry)) {
        errors.push(`tasks[${idx}] must be a plain object`);
        continue;
      }

      const rawId = entry["id"];
      let id: string | undefined;
      if (typeof rawId !== "string" || !TASK_ID_RE.test(rawId)) {
        errors.push(
          `tasks[${idx}].id must match /^[a-z0-9][a-z0-9_-]{0,47}$/`,
        );
      } else if (taskById.has(rawId)) {
        errors.push(`Duplicate task id '${rawId}' at tasks[${idx}]`);
      } else {
        id = rawId;
      }

      const label = id ?? `tasks[${idx}]`;

      if (!isNonEmptyString(entry["title"])) {
        errors.push(`Task '${label}' must have a non-empty string 'title'`);
      }

      const normalizedFiles: string[] = [];
      const rawFiles = entry["files"];
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
        errors.push(`Task '${label}' must have a non-empty 'files' array`);
      } else {
        for (let fIdx = 0; fIdx < rawFiles.length; fIdx += 1) {
          const rawPattern = rawFiles[fIdx];
          if (typeof rawPattern !== "string") {
            errors.push(`Task '${label}' files[${fIdx}] must be a string`);
            continue;
          }
          const result = normalizeRepoPattern(rawPattern);
          if (result.error !== undefined || result.normalized === undefined) {
            errors.push(
              `Task '${label}' files[${fIdx}] is invalid: ${result.error ?? "unknown error"}`,
            );
          } else {
            normalizedFiles.push(result.normalized);
          }
        }
      }

      const rawAcceptance = entry["acceptance"];
      if (!Array.isArray(rawAcceptance) || rawAcceptance.length === 0) {
        errors.push(`Task '${label}' must have a non-empty 'acceptance' array`);
      } else {
        for (let aIdx = 0; aIdx < rawAcceptance.length; aIdx += 1) {
          if (!isNonEmptyString(rawAcceptance[aIdx])) {
            errors.push(
              `Task '${label}' acceptance[${aIdx}] must be a non-empty string`,
            );
          }
        }
      }

      if (!isNonEmptyString(entry["verifyCmd"])) {
        errors.push(`Task '${label}' must have a non-empty string 'verifyCmd'`);
      }

      const dependsOn: string[] = [];
      const rawDepends = entry["dependsOn"];
      if (rawDepends !== undefined) {
        if (!Array.isArray(rawDepends)) {
          errors.push(`Task '${label}' field 'dependsOn' must be an array of task IDs`);
        } else {
          const seenDeps = new Set<string>();
          for (let dIdx = 0; dIdx < rawDepends.length; dIdx += 1) {
            const dep = rawDepends[dIdx];
            if (!isNonEmptyString(dep)) {
              errors.push(`Task '${label}' dependsOn[${dIdx}] must be a non-empty string`);
              continue;
            }
            const trimmedDep = dep.trim();
            if (seenDeps.has(trimmedDep)) {
              warnings.push(`Task '${label}' lists duplicate dependency '${trimmedDep}'`);
              continue;
            }
            seenDeps.add(trimmedDep);
            dependsOn.push(trimmedDep);
          }
        }
      }

      const rawNotes = entry["notes"];
      if (rawNotes !== undefined && typeof rawNotes !== "string") {
        errors.push(`Task '${label}' field 'notes' must be a string when provided`);
      }

      if (id !== undefined) {
        const parsed: ParsedTask = {
          id,
          files: normalizedFiles,
          dependsOn,
        };
        parsedTasks.push(parsed);
        taskById.set(id, parsed);
      }
    }
  }

  // Validate dependency references and build DAG adjacency lists.
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of parsedTasks) {
    inDegree.set(task.id, 0);
    dependents.set(task.id, []);
  }

  for (const task of parsedTasks) {
    for (const depId of task.dependsOn) {
      if (depId === task.id) {
        errors.push(`Task '${task.id}' cannot depend on itself`);
        continue;
      }
      if (!taskById.has(depId)) {
        errors.push(`Task '${task.id}' depends on unknown task '${depId}'`);
        continue;
      }
      inDegree.set(task.id, (inDegree.get(task.id) ?? 0) + 1);
      dependents.get(depId)?.push(task.id);
    }
  }

  // Topological sort into deterministic parallel waves (Kahn's algorithm).
  const waves: LiteWave[] = [];
  let ready = parsedTasks
    .filter((task) => (inDegree.get(task.id) ?? 0) === 0)
    .map((task) => task.id)
    .sort((a, b) => a.localeCompare(b));

  let placedCount = 0;
  let waveNumber = 1;
  while (ready.length > 0) {
    const waveFilesSet = new Set<string>();
    for (const taskId of ready) {
      const task = taskById.get(taskId);
      if (task !== undefined) {
        for (const f of task.files) {
          waveFilesSet.add(f);
        }
      }
    }

    waves.push({
      wave: waveNumber,
      taskIds: [...ready],
      files: [...waveFilesSet].sort((a, b) => a.localeCompare(b)),
    });
    placedCount += ready.length;

    const nextReady: string[] = [];
    for (const taskId of ready) {
      for (const dependentId of dependents.get(taskId) ?? []) {
        const nextDegree = (inDegree.get(dependentId) ?? 0) - 1;
        inDegree.set(dependentId, nextDegree);
        if (nextDegree === 0) {
          nextReady.push(dependentId);
        }
      }
    }
    nextReady.sort((a, b) => a.localeCompare(b));
    ready = nextReady;
    waveNumber += 1;
  }

  const hasCycle = placedCount < parsedTasks.length;
  if (hasCycle) {
    const placedIds = new Set(waves.flatMap((w) => w.taskIds));
    const cyclicIds = parsedTasks
      .map((t) => t.id)
      .filter((id) => !placedIds.has(id))
      .sort((a, b) => a.localeCompare(b));
    errors.push(
      `Dependency cycle detected involving tasks: ${cyclicIds.join(", ")}`,
    );
  }

  // Detect intra-wave file pattern overlaps (inter-wave overlap is permitted).
  for (const wave of waves) {
    for (let i = 0; i < wave.taskIds.length; i += 1) {
      const idA = wave.taskIds[i];
      if (idA === undefined) continue;
      const taskA = taskById.get(idA);
      if (taskA === undefined) continue;

      for (let j = i + 1; j < wave.taskIds.length; j += 1) {
        const idB = wave.taskIds[j];
        if (idB === undefined) continue;
        const taskB = taskById.get(idB);
        if (taskB === undefined) continue;

        for (const fileA of taskA.files) {
          for (const fileB of taskB.files) {
            if (patternsCanOverlap(fileA, fileB)) {
              errors.push(
                `Wave ${wave.wave} file overlap between '${idA}' (${fileA}) and '${idB}' (${fileB}): split ownership or add dependsOn`,
              );
            }
          }
        }
      }
    }
  }

  const valid = errors.length === 0;
  const executionBatches: LiteExecutionBatch[] = [];
  if (valid) {
    for (const wave of waves) {
      let batchNum = 1;
      for (let offset = 0; offset < wave.taskIds.length; offset += maxParallelWorkers) {
        executionBatches.push({
          wave: wave.wave,
          batch: batchNum,
          taskIds: wave.taskIds.slice(offset, offset + maxParallelWorkers),
        });
        batchNum += 1;
      }
    }
  }

  return {
    valid,
    ...(feature !== undefined ? { feature } : {}),
    errors,
    warnings,
    waves: hasCycle ? [] : waves,
    executionBatches,
  };
}
