import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveVerificationTier } from "../../packages/core/layer0-signals.ts";
import {
  buildVerificationAuditPrompt,
  buildVerificationReworkPrompt,
  extractAcceptanceCriteria,
} from "../../packages/core/readonly-policy.ts";
import {
  captureWorkspaceBaseline,
  captureWorkspaceBaselineAsync,
  detectWorkerAwaitingUserInput,
  detectWorkspaceProjectState,
  diffWorkspaceBaseline,
  diffWorkspaceSnapshots,
  extractClaimedFilePaths,
  parseIndependentAuditResponse,
  readGroundedFileExcerpts,
  runL1DeterministicChecks,
  runVerificationPipeline,
  snapshotWorkspaceFiles,
} from "../../packages/core/verification-engine.ts";

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "pacegate-verify-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Adaptive Verification Engine (L1 deterministic + L2 independent audit)", () => {
  it("resolves verification tier accurately across prototype, release/multi-role, and /verify", () => {
    expect(
      resolveVerificationTier({
        verifyEnabled: false,
        message: "Build a multi-role production portal",
        taskDifficulty: "deep_reasoning",
      }),
    ).toBe("none");

    expect(
      resolveVerificationTier({
        verifyEnabled: true,
        message: "做一个单文件 pomodoro.html 原型 demo",
        acceptanceCriteria: ["Timer countdown", "Play sound"],
        cloudTier: "checkpoint",
        cloudTierP: 0.8,
        taskDifficulty: "complex",
      }),
    ).toBe("checkpoint");

    expect(
      resolveVerificationTier({
        verifyEnabled: true,
        message: "搭建多角色（管理员与普通员工）审批流，支持桌面端和手机端 390px 响应式，准备上线",
        acceptanceCriteria: ["Admin approve", "Employee submit", "Mobile 390px"],
        cloudTier: "checkpoint",
        cloudTierP: 0.6,
        taskDifficulty: "complex",
      }),
    ).toBe("full_signoff");

    expect(
      resolveVerificationTier({
        verifyEnabled: true,
        forceVerify: true,
        message: "/verify",
        taskDifficulty: "trivial",
      }),
    ).toBe("full_signoff");
  });

  it("extracts acceptance criteria bullets cleanly from structured plans", () => {
    const plan = [
      "### 实现方案",
      "1. 单文件实现审批流",
      "",
      "### 验收标准",
      "- 支持**管理员**与员工角色切换",
      "- [x] 移动端 390px 无横向溢出",
      "- 数据持久化到 localStorage",
      "",
      "### 风险提示",
      "- 无",
    ].join("\n");
    const criteria = extractAcceptanceCriteria(plan, ["增加清空按钮"]);
    expect(criteria).toEqual([
      "支持管理员与员工角色切换",
      "移动端 390px 无横向溢出",
      "数据持久化到 localStorage",
      "增加清空按钮",
    ]);

    const bilingualPlan = [
      "### 其他说明",
      "1. 草稿状态机",
      "",
      "验收标准 / Acceptance Criteria",
      "员工流程：创建草稿并提交，退回后可重新提交。",
      "管理员流程：可批准或退回待审批任务。",
      "",
      "实施前请确认：",
      "是否还需要额外角色？",
    ].join("\n");
    expect(extractAcceptanceCriteria(bilingualPlan, [])).toEqual([
      "员工流程：创建草稿并提交，退回后可重新提交。",
      "管理员流程：可批准或退回待审批任务。",
    ]);
  });

  it("detects diffs, claimed paths, valid HTML/JS/JSON syntax, missing assets, and mobile viewport rules", async () => {
    const cwd = makeWorkspace();
    writeFileSync(join(cwd, "existing.txt"), "unchanged");
    const before = snapshotWorkspaceFiles(cwd);

    mkdirSync(join(cwd, "assets"), { recursive: true });
    writeFileSync(join(cwd, "assets", "app.js"), "export const ok = true;\n");
    writeFileSync(join(cwd, "config.json"), '{"version":1}');
    writeFileSync(
      join(cwd, "approval.html"),
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media (max-width:480px){body{display:flex;flex-wrap:wrap;}}</style></head><body><script>const x = 1 + 2;</script><script type="module" src="./assets/app.js"></script><script type="module">import { ok } from "./assets/app.js"; console.log(ok);</script></body></html>`,
    );

    const diff = await diffWorkspaceSnapshots(before, cwd);
    expect(diff).toEqual(["approval.html", "assets/app.js", "config.json"]);
    expect(extractClaimedFilePaths("Created `approval.html` and `https://example.com/a.js`", cwd)).toEqual([
      "approval.html",
    ]);

    const l1Ok = await runL1DeterministicChecks({
      cwd,
      beforeSnapshot: before,
      replyText: "Created `approval.html` and `config.json`.",
      tier: "full_signoff",
      acceptanceCriteria: ["Mobile 390px responsive layout"],
      userRequirements: ["桌面端与手机端响应式审批页面"],
    });
    expect(l1Ok.passed).toBe(true);
    expect(l1Ok.checks.find((c) => c.id === "syntax")?.status).toBe("pass");
    expect(l1Ok.checks.find((c) => c.id === "viewport")?.status).toBe("pass");

    // Break inline JS syntax + missing viewport + missing asset
    writeFileSync(
      join(cwd, "broken.html"),
      `<html><body><img src="./assets/missing.png"><script>const broken = (;</script></body></html>`,
    );
    const l1Bad = await runL1DeterministicChecks({
      cwd,
      beforeSnapshot: before,
      replyText: "Built `broken.html` and `ghost.html`.",
      tier: "full_signoff",
      acceptanceCriteria: ["Mobile viewport"],
      userRequirements: ["Mobile layout"],
    });
    expect(l1Bad.passed).toBe(false);
    expect(l1Bad.checks.find((c) => c.id === "artifact")?.detail).toContain("ghost.html");
    expect(l1Bad.checks.find((c) => c.id === "syntax")?.status).toBe("fail");
    expect(l1Bad.checks.find((c) => c.id === "html_assets")?.detail).toContain("missing.png");
    expect(l1Bad.checks.find((c) => c.id === "viewport")?.status).toBe("fail");
  });

  it("skips L2 LLM audit when L1 fails and supports L2 pass/fail/fallback cleanly", async () => {
    const cwd = makeWorkspace();
    const before = snapshotWorkspaceFiles(cwd);
    const auditSpy = vi.fn<() => Promise<{ text: string; provider: string; model?: string }>>(async () => ({
      text: '{"verdict":"pass","summary":"All roles pass","checks":[],"gaps":[]}',
      provider: "codex",
      model: "gpt-4.1",
    }));

    // L1 fails (no diff created) -> L2 must not even be invoked.
    const failReport = await runVerificationPipeline({
      botId: "b1",
      mainThreadId: "m1",
      tier: "full_signoff",
      round: 1,
      maxAutoFixRounds: 2,
      cwd,
      beforeSnapshot: before,
      replyText: "Done!",
      userRequirements: ["Create app.html"],
      acceptanceCriteria: ["app.html created"],
      runIndependentAudit: auditSpy,
    });
    expect(failReport.verdict).toBe("fail");
    expect(auditSpy).not.toHaveBeenCalled();

    // Create valid multi-role responsive file -> L2 runs and catches a missing role action.
    writeFileSync(
      join(cwd, "app.html"),
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media (max-width:600px){body{flex-wrap:wrap;}}</style></head><body><script>const roles = ["employee"];</script></body></html>`,
    );
    auditSpy.mockResolvedValueOnce({
      text: '```json\n{"verdict":"fail","summary":"Admin reject button missing","checks":[{"id":"role_admin","label":"Admin role flow","category":"role_flow","status":"fail","detail":"Only employee role found"}],"gaps":["Missing admin approval/reject controls"]}\n```',
      provider: "codex",
      model: "gpt-4.1",
    });

    const l2Fail = await runVerificationPipeline({
      botId: "b1",
      mainThreadId: "m1",
      tier: "full_signoff",
      round: 1,
      maxAutoFixRounds: 2,
      cwd,
      beforeSnapshot: before,
      replyText: "Created `app.html`.",
      userRequirements: ["管理员与员工双角色审批流，支持手机端"],
      acceptanceCriteria: ["Admin reject flow", "Mobile layout"],
      runIndependentAudit: auditSpy,
    });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(l2Fail.verdict).toBe("fail");
    expect(l2Fail.gaps).toEqual(["Missing admin approval/reject controls"]);
    expect(l2Fail.auditorModel).toBe("gpt-4.1");

    // Auditor unparseable / null falls back cleanly to L1 pass with warning check.
    auditSpy.mockResolvedValueOnce({ text: "not valid json", provider: "codex" });
    const l2Fallback = await runVerificationPipeline({
      botId: "b1",
      mainThreadId: "m1",
      tier: "full_signoff",
      round: 1,
      maxAutoFixRounds: 2,
      cwd,
      beforeSnapshot: before,
      replyText: "Created `app.html`.",
      userRequirements: ["Mobile layout"],
      acceptanceCriteria: ["Mobile layout"],
      runIndependentAudit: auditSpy,
    });
    expect(l2Fallback.verdict).toBe("pass");
    expect(l2Fallback.auditorProvider).toBe("deterministic_fallback");
    expect(l2Fallback.checks.some((c) => c.id === "independent_audit" && c.status === "warn")).toBe(true);

    expect(parseIndependentAuditResponse('{"verdict":"pass","summary":"OK","checks":[],"gaps":[]}')?.verdict).toBe(
      "pass",
    );

    // Prioritize HTML/code files ahead of markdown notes and include scope-boundary rules in audit prompt.
    writeFileSync(join(cwd, "a-notes.md"), "verification notes");
    const excerpts = readGroundedFileExcerpts(cwd, ["a-notes.md", "app.html"]);
    expect(excerpts[0]?.path).toBe("app.html");
    expect(excerpts[1]?.path).toBe("a-notes.md");

    const prompt = buildVerificationAuditPrompt({
      userRequirements: ["Single HTML file with localStorage"],
      acceptanceCriteria: ["Multi-role workflow"],
      changedFiles: ["app.html"],
      fileExcerpts: excerpts,
      l1Checks: [],
      workerReplyText: "Done",
    });
    expect(prompt).toContain("Strict Scope Rule");
  });

  it("ignores shell command invocations in backticks and fenced code blocks when extracting claimed files", () => {
    const cwd = makeWorkspace();
    const reply = [
      "已运行 `node test.mjs` 和 `node csv2json.mjs input.csv`，输出如下：",
      "```bash",
      "node --test queue.test.mjs",
      "cat fake-example.json",
      "```",
      "生成文件：`weighted-cache.mjs` 与 `test.mjs`（以及 `-flag.js` 应忽略）。",
    ].join("\n");
    expect(extractClaimedFilePaths(reply, cwd)).toEqual(["weighted-cache.mjs", "test.mjs"]);
  });

  it("detects empty vs existing vs unknown workspaces accurately", () => {
    const emptyDir = makeWorkspace();
    expect(detectWorkspaceProjectState(emptyDir)).toBe("empty");
    expect(detectWorkspaceProjectState(undefined)).toBe("unknown");
    expect(detectWorkspaceProjectState(join(emptyDir, "missing-subdir"))).toBe("unknown");

    execFileSync("git", ["-C", emptyDir, "init", "--quiet"]);
    expect(detectWorkspaceProjectState(emptyDir)).toBe("empty");

    mkdirSync(join(emptyDir, "src", "nested"), { recursive: true });
    writeFileSync(join(emptyDir, "src", "nested", "index.ts"), "export const ok = true;\n");
    expect(detectWorkspaceProjectState(emptyDir)).toBe("existing");

    const wideEmptyDir = makeWorkspace();
    for (let i = 0; i <= 105; i += 1) {
      mkdirSync(join(wideEmptyDir, `empty-${i}`));
    }
    expect(detectWorkspaceProjectState(wideEmptyDir)).toBe("unknown");
  });

  it("uses git-aware WorkspaceBaseline to ignore untouched dirty files and catch deep or committed edits", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    git("init", "--quiet");
    writeFileSync(join(cwd, "README.md"), "# Existing Project\n");
    git("add", "README.md");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "Initial commit",
    );
    // Pre-existing dirty untracked file before worker runs.
    writeFileSync(join(cwd, "wip.js"), "export const wip = 1;\n");

    const baseline = captureWorkspaceBaseline(cwd);
    expect(await diffWorkspaceBaseline(baseline, cwd)).toEqual([]);

    // No worker edits -> L1 requireDiff must fail instead of falsely crediting untouched wip.js.
    const noEditL1 = await runL1DeterministicChecks({
      cwd,
      beforeBaseline: baseline,
      replyText: "Reviewed the repository.",
      tier: "checkpoint",
      acceptanceCriteria: [],
      userRequirements: ["Add feature module"],
      requireDiff: true,
    });
    expect(noEditL1.passed).toBe(false);
    expect(noEditL1.changedFiles).toEqual([]);
    expect(noEditL1.checks.find((c) => c.id === "artifact")?.status).toBe("fail");

    // Worker creates src/feature.js while wip.js stays untouched.
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "feature.js"), "export const feature = 42;\n");
    expect(await diffWorkspaceBaseline(baseline, cwd)).toEqual(["src/feature.js"]);

    const featureL1 = await runL1DeterministicChecks({
      cwd,
      beforeBaseline: baseline,
      replyText: "Created `src/feature.js`.",
      tier: "checkpoint",
      acceptanceCriteria: [],
      userRequirements: ["Add feature module"],
      requireDiff: true,
    });
    expect(featureL1.passed).toBe(true);
    expect(featureL1.changedFiles).toEqual(["src/feature.js"]);

    // Worker creates a depth-9 untracked file beyond snapshot depth=8 -> still detected via git porcelain.
    const deepDir = join(cwd, "a", "b", "c", "d", "e", "f", "g", "h", "i");
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, "deep.js"), "export const deep = true;\n");
    expect(await diffWorkspaceBaseline(baseline, cwd)).toEqual([
      "a/b/c/d/e/f/g/h/i/deep.js",
      "src/feature.js",
    ]);

    // Worker commits src/feature.js -> still detected via baseline.gitHead diff!
    git("add", "src/feature.js");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "Add feature",
    );
    expect(await diffWorkspaceBaseline(baseline, cwd)).toEqual([
      "a/b/c/d/e/f/g/h/i/deep.js",
      "src/feature.js",
    ]);
  });

  it("matches subdirectory/multi-repo claimed paths, ignores archive hints, downgrades missing prose paths to warn, and skips oversized non-git scans", async () => {
    const cwd = makeWorkspace();
    const initGitRepo = (repoDir: string) => {
      mkdirSync(repoDir, { recursive: true });
      const git = (...args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
      git("init", "--quiet");
      writeFileSync(join(repoDir, "README.md"), "# Repo\n");
      git("add", "README.md");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "-m",
        "Initial commit",
      );
      return git;
    };

    const repoAlpha = join(cwd, "repo-alpha");
    const repoBeta = join(cwd, "repo-beta");
    initGitRepo(repoAlpha);
    const gitBeta = initGitRepo(repoBeta);

    // Pre-existing worktrees noise and untouched dirty file must be ignored.
    mkdirSync(join(cwd, "repo-alpha", ".worktrees", "scratch"), { recursive: true });
    writeFileSync(join(cwd, "repo-alpha", ".worktrees", "scratch", "ignored.ts"), "export const x = 1;\n");
    writeFileSync(join(repoAlpha, "dirty.txt"), "untouched dirty");

    const baseline = await captureWorkspaceBaselineAsync(cwd);
    expect(baseline.nestedRepos?.map((r) => r.relRoot)).toEqual(["repo-alpha", "repo-beta"]);
    expect(await diffWorkspaceBaseline(baseline, cwd)).toEqual([]);

    // Edit file in subdirectory inside repo-beta + commit another file -> both detected cleanly.
    mkdirSync(join(repoBeta, "config"), { recursive: true });
    writeFileSync(join(repoBeta, "config", "tsconfig.server.json"), '{"compilerOptions":{"strict":true}}\n');
    writeFileSync(join(repoBeta, "committed.mjs"), "export const ok = true;\n");
    gitBeta("add", "committed.mjs");
    gitBeta(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "Add committed module",
    );

    const changed = await diffWorkspaceBaseline(baseline, cwd);
    expect(changed).toEqual(["repo-beta/committed.mjs", "repo-beta/config/tsconfig.server.json"]);

    // Archive extraction hints ("解压后打开 zh.html") are ignored; bare `tsconfig.server.json` resolves in nested repo;
    // unverified prose path mention warns without failing L1!
    const claimed = extractClaimedFilePaths(
      "已更新 `tsconfig.server.json`，另外请把 archive.zip 解压后打开 zh.html 查看说明，参见 `missing-note.md`。",
      cwd,
    );
    expect(claimed).not.toContain("zh.html");
    expect(claimed).toContain("tsconfig.server.json");

    const l1 = await runL1DeterministicChecks({
      cwd,
      beforeBaseline: baseline,
      replyText: "已更新 `tsconfig.server.json`，解压后打开 zh.html 查看说明，顺便提及 `notes-draft.md`。",
      tier: "checkpoint",
      acceptanceCriteria: [],
      userRequirements: ["Update server tsconfig"],
    });
    expect(l1.passed).toBe(true);
    expect(l1.changedFiles).toContain("repo-beta/config/tsconfig.server.json");
    const artifactCheck = l1.checks.find((c) => c.id === "artifact");
    expect(artifactCheck?.status).toBe("warn");
    expect(artifactCheck?.detail).toContain("notes-draft.md");

    // Oversized non-git workspace hitting scan budget marks artifact check skipped instead of failing.
    const bigNonGit = makeWorkspace();
    for (let i = 0; i < 8; i += 1) {
      writeFileSync(join(bigNonGit, `file-${i}.txt`), `content-${i}`);
    }
    const bigBaseline = await captureWorkspaceBaselineAsync(bigNonGit, { maxFiles: 4 });
    const bigL1 = await runL1DeterministicChecks({
      cwd: bigNonGit,
      beforeBaseline: bigBaseline,
      replyText: "Completed inspection.",
      tier: "checkpoint",
      acceptanceCriteria: [],
      userRequirements: ["Inspect workspace"],
      requireDiff: true,
      scanOptions: { maxFiles: 4 },
    });
    expect(bigL1.passed).toBe(true);
    expect(bigL1.checks.find((c) => c.id === "artifact")?.status).toBe("skipped");
    expect(bigL1.checks.find((c) => c.id === "artifact")?.detail).toContain("exceeded");
  });

  it("detects worker auth/decision waits and adapts audit & rework prompts for research_or_audit", () => {
    expect(
      detectWorkerAwaitingUserInput("请打开 https://github.com/login/device 并输入设备码 ABCD-1234 完成授权。"),
    ).toEqual({ awaiting: true, reason: "等待用户完成授权或登录" });
    expect(
      detectWorkerAwaitingUserInput("需要你先拍板决定采用方案 A 还是方案 B，确认后我继续。"),
    ).toEqual({ awaiting: true, reason: "等待用户确认或决策" });
    expect(detectWorkerAwaitingUserInput("已创建 `index.html` 并验证通过。").awaiting).toBe(false);

    const researchAudit = buildVerificationAuditPrompt({
      userRequirements: ["对比两种缓存方案并给出推荐"],
      acceptanceCriteria: [],
      changedFiles: [],
      fileExcerpts: [],
      l1Checks: [],
      workerReplyText: "已完成调研对比",
      executionKind: "research_or_audit",
    });
    expect(researchAudit).toContain("research and QA audit evaluator");
    expect(researchAudit).toContain("Do NOT mark verdict='fail' simply because no workspace files were edited");

    const researchRework = buildVerificationReworkPrompt(
      {
        tier: "full_signoff",
        verdict: "fail",
        round: 1,
        maxAutoFixRounds: 2,
        auditorProvider: "codex",
        summary: "Missing option trade-off evidence",
        checks: [],
        gaps: ["Add latency comparison"],
        evaluatedAt: 100,
      },
      [],
      "research_or_audit",
    );
    expect(researchRework).toContain("do not modify workspace files unless explicitly requested");
  });
});
