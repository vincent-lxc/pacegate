import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveVerificationTier } from "../../packages/core/layer0-signals.ts";
import { buildVerificationAuditPrompt, extractAcceptanceCriteria } from "../../packages/core/readonly-policy.ts";
import {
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
});
