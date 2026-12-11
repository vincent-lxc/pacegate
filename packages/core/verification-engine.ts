import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import {
  redactSensitiveText,
  type VerificationCheckItem,
  type VerificationReport,
  type VerificationTier,
} from "../shared/contracts.ts";
import { buildVerificationAuditPrompt, type WorkspaceProjectState } from "./readonly-policy.ts";

export type { WorkspaceProjectState };

const execFileAsync = promisify(execFile);

export type WorkspaceSnapshot = Map<string, { size: number; mtimeMs: number }>;

export interface WorkspaceBaseline {
  files: WorkspaceSnapshot;
  gitHead?: string;
  gitDirty?: Map<string, { status: string; size: number; mtimeMs: number }>;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-server",
  ".next",
  ".wrangler",
  ".cache",
  "build",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
]);
const WORKSPACE_PROBE_IGNORE = new Set([
  ".git",
  ".hg",
  ".svn",
  ".DS_Store",
  "Thumbs.db",
  "node_modules",
  ".cache",
  ".next",
  ".wrangler",
  "dist",
  "dist-server",
  "build",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
]);
const EXCERPT_EXTS = new Set([".html", ".htm", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css", ".json", ".py", ".md"]);
const CLAIMED_FILE_EXTS =
  "(?:html?|js|mjs|cjs|ts|tsx|jsx|css|json|py|md|txt|csv|svg|ya?ml|sh)";
const BACKTICK_PATH_RE = new RegExp("`([\\w./@-]+?\\." + CLAIMED_FILE_EXTS + ")`", "gi");
const BARE_PATH_RE = new RegExp("(?:^|[\\s(\\[])([\\w./-]+?\\." + CLAIMED_FILE_EXTS + ")(?=$|[\\s),.:;\\]])", "gi");
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const BACKTICK_SHELL_CMD_RE =
  /`(?:node|npx|npm|pnpm|yarn|bun|deno|python3?|bash|sh|zsh|chmod|ls|cat|curl|git|rm|cp|mv|mkdir|cd|tsx|ts-node|vitest|jest|pytest)\s+[^`\n]+`/gi;
const RESPONSIVE_HINT_RE = /(?:移动|手机|响应式|多端|多终端|390|mobile|responsive|viewport|desktop)/i;
const GIT_CANDIDATE_PATHS =
  process.platform === "win32"
    ? [
        "C:\\Program Files\\Git\\cmd\\git.exe",
        "C:\\Program Files\\Git\\bin\\git.exe",
        "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
      ]
    : ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git", "/bin/git"];

let cachedGitExecutable: string | null | undefined;

function resolveGitExecutable(): string | null {
  if (cachedGitExecutable !== undefined) return cachedGitExecutable;
  for (const candidate of GIT_CANDIDATE_PATHS) {
    if (existsSync(candidate)) {
      cachedGitExecutable = candidate;
      return candidate;
    }
  }
  cachedGitExecutable = null;
  return null;
}

function readSortedEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
}

function statRegularFile(absPath: string): { size: number; mtimeMs: number } | null {
  try {
    const st = statSync(absPath);
    return st.isFile() ? { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) } : null;
  } catch {
    return null;
  }
}

function isSameFileMeta(a?: { size: number; mtimeMs: number }, b?: { size: number; mtimeMs: number }): boolean {
  if (!a || !b) return false;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function resolveUnderWorkspace(cwd: string, relOrAbs: string): { abs: string; rel: string } | null {
  const root = path.resolve(cwd);
  const abs = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(root, relOrAbs);
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return null;
  const rel = toPosix(path.relative(root, abs));
  if (!rel || rel === "." || rel.startsWith("..")) return null;
  return { abs, rel };
}

function probeDirectoryEntries(dir: string, depth: number, budget: { visited: number }): "existing" | "unknown" | null {
  if (depth > 3) return null;
  const entries = readSortedEntries(dir);
  if (!entries) return null;
  for (const entry of entries.filter((item) => !WORKSPACE_PROBE_IGNORE.has(item.name))) {
    if (budget.visited >= 100) return "unknown";
    budget.visited += 1;
    if (entry.isFile()) return "existing";
    if (!entry.isDirectory()) continue;
    const nested = probeDirectoryEntries(path.join(dir, entry.name), depth + 1, budget);
    if (nested) return nested;
  }
  return null;
}

/** Quickly detects whether cwd contains an existing project, is empty, or is unavailable. */
export function detectWorkspaceProjectState(cwd?: string): WorkspaceProjectState {
  if (!cwd || !existsSync(cwd)) return "unknown";
  const root = path.resolve(cwd);
  if (!readSortedEntries(root)) return "unknown";
  return probeDirectoryEntries(root, 0, { visited: 0 }) ?? "empty";
}

/** Captures a lightweight size/mtime snapshot of files under cwd (depth <= 8, max 5,000 entries). */
export function snapshotWorkspaceFiles(cwd?: string): WorkspaceSnapshot {
  const out: WorkspaceSnapshot = new Map();
  if (!cwd || !existsSync(cwd)) return out;
  const root = path.resolve(cwd);

  const walk = (dir: string, depth: number) => {
    if (depth > 8 || out.size >= 5_000) return;
    const entries = readSortedEntries(dir);
    if (!entries) return;
    for (const entry of entries) {
      if (out.size >= 5_000) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, depth + 1);
      } else if (entry.isFile()) {
        const meta = statRegularFile(abs);
        if (meta) out.set(toPosix(path.relative(root, abs)), meta);
      }
    }
  };

  walk(root, 0);
  return out;
}

function parseGitPorcelain(stdout: string): Array<{ status: string; path: string }> {
  const out: Array<{ status: string; path: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let candidate = rawLine.slice(3).trim();
    const arrowIdx = candidate.indexOf(" -> ");
    if (arrowIdx >= 0) candidate = candidate.slice(arrowIdx + 4).trim();
    candidate = candidate.replace(/^"(.*)"$/, "$1");
    if (candidate) out.push({ status, path: toPosix(candidate) });
  }
  return out;
}

async function listGitChangedEntries(cwd: string): Promise<Array<{ status: string; path: string }>> {
  const gitBin = resolveGitExecutable();
  if (!gitBin || !existsSync(path.join(cwd, ".git"))) return [];
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ["-C", cwd, "-c", "core.quotepath=false", "status", "--porcelain", "-uall"],
      { timeout: 2_500 },
    );
    return parseGitPorcelain(stdout);
  } catch {
    return [];
  }
}

function readGitHeadSync(gitBin: string, cwd: string): string | undefined {
  try {
    const headOut = execFileSync(gitBin, ["-C", cwd, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return headOut || undefined;
  } catch {
    return undefined;
  }
}

function readGitDirtySync(
  gitBin: string,
  cwd: string,
): Map<string, { status: string; size: number; mtimeMs: number }> | undefined {
  try {
    const statusOut = execFileSync(
      gitBin,
      ["-C", cwd, "-c", "core.quotepath=false", "status", "--porcelain", "-uall"],
      {
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const gitDirty = new Map<string, { status: string; size: number; mtimeMs: number }>();
    for (const entry of parseGitPorcelain(statusOut)) {
      const resolved = resolveUnderWorkspace(cwd, entry.path);
      if (!resolved) continue;
      const meta = statRegularFile(resolved.abs);
      if (meta) gitDirty.set(resolved.rel, { status: entry.status, ...meta });
    }
    return gitDirty;
  } catch {
    return undefined;
  }
}

/** Captures both a bounded file snapshot and pre-existing git HEAD / dirty baseline before execution. */
export function captureWorkspaceBaseline(cwd?: string): WorkspaceBaseline {
  const files = snapshotWorkspaceFiles(cwd);
  const gitBin = resolveGitExecutable();
  if (!cwd || !gitBin || !existsSync(path.join(cwd, ".git"))) {
    return { files };
  }
  const gitHead = readGitHeadSync(gitBin, cwd);
  const gitDirty = readGitDirtySync(gitBin, cwd);

  return {
    files,
    ...(gitHead ? { gitHead } : {}),
    ...(gitDirty ? { gitDirty } : {}),
  };
}

function collectSnapshotDiffs(
  before: WorkspaceSnapshot | undefined,
  after: WorkspaceSnapshot,
  changed: Set<string>,
): void {
  for (const [rel, meta] of after.entries()) {
    if (!isSameFileMeta(before?.get(rel), meta)) {
      changed.add(rel);
    }
  }
}

async function collectSnapshotGitFallback(
  cwd: string,
  before: WorkspaceSnapshot | undefined,
  after: WorkspaceSnapshot,
  changed: Set<string>,
): Promise<void> {
  for (const entry of await listGitChangedEntries(cwd)) {
    const resolved = resolveUnderWorkspace(cwd, entry.path);
    if (!resolved || !statRegularFile(resolved.abs)) continue;
    if (isSameFileMeta(before?.get(resolved.rel), after.get(resolved.rel))) continue;
    changed.add(resolved.rel);
  }
}

/** Computes relative workspace files added or modified since baseline snapshot. */
export async function diffWorkspaceSnapshots(before: WorkspaceSnapshot | undefined, cwd?: string): Promise<string[]> {
  if (!cwd || !existsSync(cwd)) return [];
  const after = snapshotWorkspaceFiles(cwd);
  const changed = new Set<string>();
  if (before) {
    collectSnapshotDiffs(before, after, changed);
  }
  if (!before || changed.size === 0) {
    await collectSnapshotGitFallback(cwd, before, after, changed);
  }
  return [...changed].sort((a, b) => a.localeCompare(b));
}

function isUnchangedGitDirtyEntry(
  rel: string,
  status: string,
  meta: { size: number; mtimeMs: number },
  baseline: WorkspaceBaseline | undefined,
): boolean {
  const prevGit = baseline?.gitDirty?.get(rel);
  if (prevGit) {
    return prevGit.status === status && isSameFileMeta(prevGit, meta);
  }
  if (baseline?.gitDirty) return false;
  return isSameFileMeta(baseline?.files.get(rel), meta);
}

async function collectGitDirtyDiffs(
  cwd: string,
  baseline: WorkspaceBaseline | undefined,
  changed: Set<string>,
): Promise<void> {
  for (const entry of await listGitChangedEntries(cwd)) {
    const resolved = resolveUnderWorkspace(cwd, entry.path);
    if (!resolved) continue;
    const meta = statRegularFile(resolved.abs);
    if (!meta || isUnchangedGitDirtyEntry(resolved.rel, entry.status, meta, baseline)) continue;
    changed.add(resolved.rel);
  }
}

async function collectGitCommittedDiffs(
  cwd: string,
  baseHead: string,
  changed: Set<string>,
): Promise<void> {
  const gitBin = resolveGitExecutable();
  if (!gitBin) return;
  try {
    const { stdout: headStdout } = await execFileAsync(gitBin, ["-C", cwd, "rev-parse", "HEAD"], { timeout: 2_500 });
    const currentHead = headStdout.trim();
    if (!currentHead || currentHead === baseHead) return;
    const { stdout: diffOut } = await execFileAsync(
      gitBin,
      ["-C", cwd, "-c", "core.quotepath=false", "diff", "--name-only", baseHead, "HEAD"],
      { timeout: 2_500 },
    );
    for (const rawLine of diffOut.split(/\r?\n/)) {
      const candidate = rawLine.trim().replace(/^"(.*)"$/, "$1");
      if (!candidate) continue;
      const resolved = resolveUnderWorkspace(cwd, toPosix(candidate));
      if (resolved && statRegularFile(resolved.abs)) changed.add(resolved.rel);
    }
  } catch {
    // Ignore git commit comparison errors.
  }
}

/** Computes files added, modified, or committed since a WorkspaceBaseline without misattributing untouched dirty files. */
export async function diffWorkspaceBaseline(baseline: WorkspaceBaseline | undefined, cwd?: string): Promise<string[]> {
  if (!cwd || !existsSync(cwd)) return [];
  const after = snapshotWorkspaceFiles(cwd);
  const changed = new Set<string>();
  collectSnapshotDiffs(baseline?.files, after, changed);

  if (existsSync(path.join(cwd, ".git"))) {
    await collectGitDirtyDiffs(cwd, baseline, changed);
    if (baseline?.gitHead) {
      await collectGitCommittedDiffs(cwd, baseline.gitHead, changed);
    }
  }

  return [...changed].sort((a, b) => a.localeCompare(b));
}

/** Extracts plausible file paths mentioned in the worker summary, ignoring URLs and engine notes. */
export function extractClaimedFilePaths(replyText: string, cwd?: string): string[] {
  const found = new Set<string>();
  const tryAdd = (raw: string) => {
    const cleaned = raw.trim().replace(/[),.;:'"`]+$/, "");
    if (!cleaned || /\s/.test(cleaned) || cleaned.startsWith("-") || /^https?:\/\//i.test(cleaned)) return;
    if (/(?:providers\/antigravity\/|\/antigravity-acp\/brain\/|node_modules\/)/i.test(cleaned)) return;
    if (cleaned.startsWith("/api/") || cleaned.startsWith("/v1/")) return;
    if (cwd && path.isAbsolute(cleaned)) {
      const resolved = resolveUnderWorkspace(cwd, cleaned);
      if (resolved) found.add(resolved.rel);
      return;
    }
    if (path.isAbsolute(cleaned) || cleaned.startsWith("..")) return;
    found.add(toPosix(cleaned.replace(/^\.\//, "")));
  };

  const sanitized = replyText
    .replace(FENCED_CODE_RE, " ")
    .replace(BACKTICK_SHELL_CMD_RE, " ");

  for (const match of sanitized.matchAll(BACKTICK_PATH_RE)) {
    if (match[1]) tryAdd(match[1]);
  }
  for (const match of sanitized.matchAll(BARE_PATH_RE)) {
    if (match[1]) tryAdd(match[1]);
  }
  return [...found].slice(0, 16);
}

function excerptPriority(rel: string): number {
  const ext = path.extname(rel).toLowerCase();
  if (ext === ".html" || ext === ".htm") return 0;
  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".jsx" || ext === ".py") {
    return 1;
  }
  if (ext === ".css" || ext === ".json") return 2;
  return 3;
}

/** Reads redacted excerpts of changed code/UI files so independent L2 audit is grounded in disk state. */
export function readGroundedFileExcerpts(
  cwd: string,
  relPaths: readonly string[],
  maxTotalBytes = 18_000,
): Array<{ path: string; excerpt: string }> {
  const sorted = [...relPaths].sort((a, b) => excerptPriority(a) - excerptPriority(b) || a.localeCompare(b));
  const out: Array<{ path: string; excerpt: string }> = [];
  let remaining = maxTotalBytes;
  for (const rel of sorted) {
    if (remaining <= 200) break;
    const ext = path.extname(rel).toLowerCase();
    if (!EXCERPT_EXTS.has(ext)) continue;
    const resolved = resolveUnderWorkspace(cwd, rel);
    if (!resolved || !existsSync(resolved.abs)) continue;
    try {
      const content = readFileSync(resolved.abs, "utf8");
      const perFileBudget = ext === ".md" ? 2_400 : 9_000;
      const maxSlice = Math.min(remaining, perFileBudget);
      const redacted = redactSensitiveText(content);
      const excerpt =
        redacted.length > maxSlice
          ? `${redacted.slice(0, Math.floor(maxSlice * 0.38))}\n/* ...truncated... */\n${redacted.slice(-Math.floor(maxSlice * 0.6))}`
          : redacted;
      out.push({ path: resolved.rel, excerpt });
      remaining -= Buffer.byteLength(excerpt, "utf8");
    } catch {
      // Skip binary or unreadable files.
    }
  }
  return out;
}

async function checkModuleScriptSyntax(code: string): Promise<string | null> {
  const tempDir = path.join(tmpdir(), "pacegate-checks");
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const tempFile = path.join(tempDir, `mod-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  try {
    writeFileSync(tempFile, code, { mode: 0o600 });
    await execFileAsync("node", ["--check", tempFile], { timeout: 5_000 });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "Module script syntax error";
  } finally {
    rmSync(tempFile, { force: true });
  }
}

async function checkHtmlSyntax(absPath: string, relPath: string): Promise<string | null> {
  const html = readFileSync(absPath, "utf8");
  if (!html.trim()) return `${relPath}: HTML file is empty`;
  const openScripts = (html.match(/<script\b[^>]*>/gi) ?? []).length;
  const closeScripts = (html.match(/<\/script>/gi) ?? []).length;
  if (openScripts !== closeScripts) {
    return `${relPath}: unbalanced <script> tags (${openScripts} open vs ${closeScripts} close)`;
  }

  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let blockIndex = 0;
  for (const match of html.matchAll(scriptRe)) {
    blockIndex += 1;
    const attrs = match[1] ?? "";
    const code = match[2] ?? "";
    if (/\bsrc\s*=/i.test(attrs) || !code.trim()) continue;
    const typeMatch = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const scriptType = (typeMatch?.[1] ?? "").trim().toLowerCase();
    if (
      scriptType &&
      scriptType !== "text/javascript" &&
      scriptType !== "application/javascript" &&
      scriptType !== "module"
    ) {
      continue;
    }
    if (scriptType === "module") {
      const modErr = await checkModuleScriptSyntax(code);
      if (modErr) return `${relPath} (module script #${blockIndex}): ${modErr.split("\n")[0]}`;
    } else {
      try {
        new vm.Script(code, { filename: `${relPath}#script-${blockIndex}` });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return `${relPath} (script #${blockIndex}): ${msg}`;
      }
    }
  }
  return null;
}

async function checkFileSyntax(absPath: string, relPath: string): Promise<string | null> {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(readFileSync(absPath, "utf8"));
      return null;
    } catch (err) {
      return `${relPath}: ${err instanceof Error ? err.message : "Invalid JSON"}`;
    }
  }
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    try {
      await execFileAsync("node", ["--check", absPath], { timeout: 5_000 });
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "JS syntax error";
      return `${relPath}: ${msg.split("\n").slice(0, 2).join(" ")}`;
    }
  }
  if (ext === ".html" || ext === ".htm") {
    return checkHtmlSyntax(absPath, relPath);
  }
  if (ext === ".py") {
    try {
      await execFileAsync("python3", ["-m", "py_compile", absPath], { timeout: 5_000 });
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      const msg = err instanceof Error ? err.message : "Python syntax error";
      return `${relPath}: ${msg.split("\n").slice(0, 2).join(" ")}`;
    }
  }
  return null;
}

function findMissingHtmlAssets(cwd: string, htmlAbsPath: string, htmlRelPath: string): string[] {
  const html = readFileSync(htmlAbsPath, "utf8");
  const missing: string[] = [];
  const attrRe = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  const htmlDir = path.dirname(htmlAbsPath);
  const root = path.resolve(cwd);

  for (const match of html.matchAll(attrRe)) {
    const rawRef = (match[1] ?? "").trim();
    if (
      !rawRef ||
      rawRef.startsWith("#") ||
      rawRef.startsWith("data:") ||
      rawRef.startsWith("mailto:") ||
      rawRef.startsWith("tel:") ||
      rawRef.startsWith("javascript:") ||
      rawRef.startsWith("//") ||
      /^https?:/i.test(rawRef) ||
      rawRef.includes("${") ||
      rawRef.includes("{{")
    ) {
      continue;
    }
    const cleanRef = rawRef.split(/[?#]/)[0] ?? "";
    if (!cleanRef) continue;
    const candidate = cleanRef.startsWith("/") ? path.resolve(root, `.${cleanRef}`) : path.resolve(htmlDir, cleanRef);
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) continue;
    if (!existsSync(candidate)) {
      missing.push(`${htmlRelPath} -> ${cleanRef}`);
    }
  }
  return missing.slice(0, 6);
}

/** Runs low-latency deterministic L1 checks (artifacts, syntax, HTML assets, responsive viewport). */
export async function runL1DeterministicChecks(input: {
  cwd?: string;
  beforeSnapshot?: WorkspaceSnapshot;
  beforeBaseline?: WorkspaceBaseline;
  replyText: string;
  tier: VerificationTier;
  acceptanceCriteria: readonly string[];
  userRequirements: readonly string[];
  requireDiff?: boolean;
}): Promise<{ checks: VerificationCheckItem[]; changedFiles: string[]; passed: boolean }> {
  const { cwd, beforeSnapshot, beforeBaseline, replyText, tier, acceptanceCriteria, userRequirements, requireDiff = true } = input;
  if (!cwd || !existsSync(cwd)) {
    return {
      checks: [
        {
          id: "artifact",
          label: "Workspace artifacts",
          category: "artifact",
          status: "skipped",
          detail: "No workspace path provided",
        },
      ],
      changedFiles: [],
      passed: true,
    };
  }

  const changedFiles = beforeBaseline
    ? await diffWorkspaceBaseline(beforeBaseline, cwd)
    : await diffWorkspaceSnapshots(beforeSnapshot, cwd);
  const claimedPaths = extractClaimedFilePaths(replyText, cwd);
  const missingClaimed: string[] = [];
  const emptyClaimed: string[] = [];
  const existingClaimed: string[] = [];

  for (const rel of claimedPaths) {
    const resolved = resolveUnderWorkspace(cwd, rel);
    if (!resolved || !existsSync(resolved.abs)) {
      missingClaimed.push(rel);
      continue;
    }
    try {
      const st = statSync(resolved.abs);
      if (st.isFile() && st.size === 0) {
        emptyClaimed.push(rel);
      } else {
        existingClaimed.push(resolved.rel);
      }
    } catch {
      missingClaimed.push(rel);
    }
  }

  let targetFiles = [...new Set([...changedFiles, ...existingClaimed])].slice(0, 12);
  if (!requireDiff && targetFiles.length === 0) {
    const snap = snapshotWorkspaceFiles(cwd);
    targetFiles = [...snap.keys()]
      .filter((f) => /\.(?:html?|js|mjs|cjs|json|py|css|ts)$/i.test(f))
      .slice(0, 8);
  }

  const checks: VerificationCheckItem[] = [];
  let passed = true;

  // 1. Artifact landing check
  if (missingClaimed.length > 0 || emptyClaimed.length > 0) {
    passed = false;
    const problems = [
      ...(missingClaimed.length > 0 ? [`missing: ${missingClaimed.join(", ")}`] : []),
      ...(emptyClaimed.length > 0 ? [`empty: ${emptyClaimed.join(", ")}`] : []),
    ];
    checks.push({
      id: "artifact",
      label: "Workspace artifacts",
      category: "artifact",
      status: "fail",
      detail: problems.join("; "),
    });
  } else if (requireDiff && targetFiles.length === 0) {
    passed = false;
    checks.push({
      id: "artifact",
      label: "Workspace artifacts",
      category: "artifact",
      status: "fail",
      detail: "No created or modified files found in workspace",
    });
  } else {
    checks.push({
      id: "artifact",
      label: "Workspace artifacts",
      category: "artifact",
      status: targetFiles.length > 0 ? "pass" : "skipped",
      detail:
        targetFiles.length > 0
          ? `${targetFiles.length} file(s): ${targetFiles.slice(0, 4).join(", ")}`
          : "No workspace artifacts changed",
    });
  }

  // 2. Syntax check
  const syntaxTargets = targetFiles.filter((rel) => /\.(?:html?|js|mjs|cjs|json|py)$/i.test(rel));
  const syntaxErrors: string[] = [];
  for (const rel of syntaxTargets) {
    const resolved = resolveUnderWorkspace(cwd, rel);
    if (!resolved || !existsSync(resolved.abs)) continue;
    const err = await checkFileSyntax(resolved.abs, resolved.rel);
    if (err) syntaxErrors.push(err);
  }
  if (syntaxErrors.length > 0) {
    passed = false;
    checks.push({
      id: "syntax",
      label: "Syntax & script validation",
      category: "syntax",
      status: "fail",
      detail: syntaxErrors.slice(0, 3).join("; "),
    });
  } else {
    checks.push({
      id: "syntax",
      label: "Syntax & script validation",
      category: "syntax",
      status: syntaxTargets.length > 0 ? "pass" : "skipped",
      detail: syntaxTargets.length > 0 ? `Validated ${syntaxTargets.length} file(s)` : "No script/config files",
    });
  }

  // 3. HTML local asset link check
  const htmlTargets = targetFiles.filter((rel) => /\.html?$/i.test(rel));
  const missingAssets: string[] = [];
  for (const rel of htmlTargets) {
    const resolved = resolveUnderWorkspace(cwd, rel);
    if (!resolved || !existsSync(resolved.abs)) continue;
    missingAssets.push(...findMissingHtmlAssets(cwd, resolved.abs, resolved.rel));
  }
  if (htmlTargets.length > 0) {
    if (missingAssets.length > 0) {
      passed = false;
      checks.push({
        id: "html_assets",
        label: "HTML local asset references",
        category: "runtime",
        status: "fail",
        detail: `Missing referenced file(s): ${missingAssets.slice(0, 4).join(", ")}`,
      });
    } else {
      checks.push({
        id: "html_assets",
        label: "HTML local asset references",
        category: "runtime",
        status: "pass",
        detail: `Checked ${htmlTargets.length} HTML file(s)`,
      });
    }
  }

  // 4. Multi-terminal / responsive viewport check when full_signoff asks for mobile/desktop
  const corpus = [...userRequirements, ...acceptanceCriteria, replyText].join("\n");
  if (tier === "full_signoff" && htmlTargets.length > 0 && RESPONSIVE_HINT_RE.test(corpus)) {
    const viewportFailures: string[] = [];
    for (const rel of htmlTargets) {
      const resolved = resolveUnderWorkspace(cwd, rel);
      if (!resolved || !existsSync(resolved.abs)) continue;
      const html = readFileSync(resolved.abs, "utf8");
      const hasViewportMeta = /<meta\b[^>]*name=["']viewport["'][^>]*>/i.test(html);
      const hasResponsiveCss = /@media\b|flex-wrap\s*:|auto-fit|auto-fill|clamp\(/i.test(html);
      if (!hasViewportMeta) {
        viewportFailures.push(`${rel}: missing <meta name="viewport">`);
      } else if (!hasResponsiveCss) {
        viewportFailures.push(`${rel}: missing responsive layout CSS (@media / flex-wrap / auto-fit)`);
      }
    }
    if (viewportFailures.length > 0) {
      passed = false;
      checks.push({
        id: "viewport",
        label: "Mobile & responsive viewport setup",
        category: "viewport",
        status: "fail",
        detail: viewportFailures.join("; "),
      });
    } else {
      checks.push({
        id: "viewport",
        label: "Mobile & responsive viewport setup",
        category: "viewport",
        status: "pass",
        detail: `Verified viewport meta & responsive rules in ${htmlTargets.length} HTML file(s)`,
      });
    }
  }

  return { checks, changedFiles: targetFiles, passed };
}

/** Parses strict JSON returned by independent L2 verifier model. */
export function parseIndependentAuditResponse(raw: string): {
  verdict: "pass" | "fail";
  summary: string;
  checks: VerificationCheckItem[];
  gaps: string[];
} | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    parsed = json as Record<string, unknown>;
  } catch {
    return null;
  }

  const verdict = parsed.verdict === "pass" || parsed.verdict === "fail" ? parsed.verdict : null;
  if (!verdict) return null;

  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 300)
      : verdict === "pass"
        ? "Independent audit passed."
        : "Independent audit found missing requirements.";

  const validCats = new Set(["artifact", "syntax", "runtime", "requirement", "role_flow", "viewport"]);
  const validStatuses = new Set(["pass", "fail", "warn", "skipped"]);
  const rawChecks = Array.isArray(parsed.checks) ? parsed.checks : [];
  const checks: VerificationCheckItem[] = [];
  for (let i = 0; i < rawChecks.length && checks.length < 10; i += 1) {
    const item = rawChecks[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === "string" ? obj.label.trim().slice(0, 120) : "";
    if (!label) continue;
    const category =
      typeof obj.category === "string" && validCats.has(obj.category)
        ? (obj.category as VerificationCheckItem["category"])
        : "requirement";
    const status =
      typeof obj.status === "string" && validStatuses.has(obj.status)
        ? (obj.status as VerificationCheckItem["status"])
        : verdict === "pass"
          ? "pass"
          : "fail";
    const id =
      typeof obj.id === "string" && obj.id.trim() ? `audit_${obj.id.trim().slice(0, 40)}` : `audit_${i + 1}`;
    const detail = typeof obj.detail === "string" && obj.detail.trim() ? obj.detail.trim().slice(0, 220) : undefined;
    checks.push({ id, label, category, status, ...(detail ? { detail } : {}) });
  }

  const rawGaps = Array.isArray(parsed.gaps) ? parsed.gaps : [];
  const gaps = rawGaps
    .filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    .map((g) => g.trim().slice(0, 220))
    .slice(0, 8);

  if (verdict === "fail" && gaps.length === 0) {
    for (const c of checks) {
      if (c.status === "fail") gaps.push(c.detail ? `${c.label}: ${c.detail}` : c.label);
    }
    if (gaps.length === 0) gaps.push(summary);
  }

  return { verdict, summary, checks, gaps };
}

/** Executes tiered verification: L1 deterministic checks always, plus L2 read-only audit on full_signoff. */
export async function runVerificationPipeline(input: {
  botId: string;
  mainThreadId: string;
  tier: VerificationTier;
  round: number;
  maxAutoFixRounds: number;
  cwd?: string;
  beforeSnapshot?: WorkspaceSnapshot;
  beforeBaseline?: WorkspaceBaseline;
  replyText: string;
  userRequirements: readonly string[];
  acceptanceCriteria: readonly string[];
  requireDiff?: boolean;
  verifierTimeoutMs?: number;
  runIndependentAudit?: (args: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<{ text: string; provider: string; model?: string } | null>;
  now?: number;
}): Promise<VerificationReport> {
  const evaluatedAt = input.now ?? Date.now();
  const l1 = await runL1DeterministicChecks({
    cwd: input.cwd,
    beforeSnapshot: input.beforeSnapshot,
    beforeBaseline: input.beforeBaseline,
    replyText: input.replyText,
    tier: input.tier,
    acceptanceCriteria: input.acceptanceCriteria,
    userRequirements: input.userRequirements,
    requireDiff: input.requireDiff,
  });

  if (!l1.passed) {
    const gaps = l1.checks
      .filter((c) => c.status === "fail")
      .map((c) => (c.detail ? `${c.label}: ${c.detail}` : c.label));
    return {
      tier: input.tier,
      verdict: "fail",
      round: input.round,
      maxAutoFixRounds: input.maxAutoFixRounds,
      auditorProvider: "deterministic",
      summary: gaps[0] ?? "Deterministic verification failed.",
      checks: l1.checks,
      gaps,
      evaluatedAt,
    };
  }

  if (input.tier !== "full_signoff") {
    return {
      tier: input.tier,
      verdict: "pass",
      round: input.round,
      maxAutoFixRounds: input.maxAutoFixRounds,
      auditorProvider: "deterministic",
      summary: "Deterministic checkpoint checks passed.",
      checks: l1.checks,
      gaps: [],
      evaluatedAt,
    };
  }

  if (input.runIndependentAudit) {
    const fileExcerpts =
      input.cwd && l1.changedFiles.length > 0 ? readGroundedFileExcerpts(input.cwd, l1.changedFiles) : [];
    const prompt = buildVerificationAuditPrompt({
      userRequirements: input.userRequirements,
      acceptanceCriteria: input.acceptanceCriteria,
      changedFiles: l1.changedFiles,
      fileExcerpts,
      l1Checks: l1.checks,
      workerReplyText: input.replyText,
    });
    try {
      const auditResult = await input.runIndependentAudit({
        botId: input.botId,
        threadId: input.mainThreadId,
        prompt,
        timeoutMs: input.verifierTimeoutMs ?? 25_000,
      });
      if (auditResult?.text) {
        const parsed = parseIndependentAuditResponse(auditResult.text);
        if (parsed) {
          const seenIds = new Set(l1.checks.map((c) => c.id));
          const mergedChecks = [...l1.checks];
          for (const item of parsed.checks) {
            const uniqueId = seenIds.has(item.id) ? `${item.id}_${mergedChecks.length}` : item.id;
            seenIds.add(uniqueId);
            mergedChecks.push({ ...item, id: uniqueId });
          }
          return {
            tier: input.tier,
            verdict: parsed.verdict,
            round: input.round,
            maxAutoFixRounds: input.maxAutoFixRounds,
            auditorProvider: auditResult.provider,
            ...(auditResult.model ? { auditorModel: auditResult.model } : {}),
            summary: parsed.summary,
            checks: mergedChecks,
            gaps: parsed.gaps,
            evaluatedAt,
          };
        }
      }
    } catch {
      // Independent auditor error/timeout degrades cleanly to L1 pass + warning check.
    }
  }

  return {
    tier: input.tier,
    verdict: "pass",
    round: input.round,
    maxAutoFixRounds: input.maxAutoFixRounds,
    auditorProvider: "deterministic_fallback",
    summary: "Deterministic L1 checks passed; independent auditor unavailable or skipped.",
    checks: [
      ...l1.checks,
      {
        id: "independent_audit",
        label: "Independent requirement audit",
        category: "requirement",
        status: "warn",
        detail: "Auditor unavailable — please review and sign off",
      },
    ],
    gaps: [],
    evaluatedAt,
  };
}
