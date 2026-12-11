import {
  redactSensitiveText,
  type VerificationCheckItem,
  type VerificationReport,
  type VerificationTier,
} from "../shared/contracts.ts";

export type WorkspaceProjectState = "empty" | "existing" | "unknown";

/**
 * Injected only into the volatile prompt section during read-only clarifying turns so systemStable remains byte-identical.
 * Allows targeted read-only codebase inspection when an existing project is present, while forbidding writes and external plan artifacts.
 */
export const VOLATILE_CLARIFYING_PROTOCOL = [
  "Read-only planning mode is active for this turn.",
  "Do not modify workspace files, create branches, run git commit/push, or write plans into external artifact/markdown files such as implementation_plan.md.",
  "If the workspace already contains an existing project, you may use targeted read-only file reads or read-only inspection commands (such as ls, find, rg, cat, or git status/diff) to ground your plan in the actual codebase; never execute write, build, install, or side-effecting commands.",
  "Always write the full structured proposal and clarifying options directly in your inline chat reply text, referencing concrete existing files or interfaces when relevant, then clarify ambiguous requirements and key trade-offs with concise numbered questions.",
  "Include a short structured '验收标准 / Acceptance Criteria' bullet section (covering key user flows, constraints, and edge cases; include roles and desktop/mobile viewports when relevant) inside your proposal.",
  "Wait for the user's confirmation before executing code edits.",
].join(" ");

/**
 * Strict no-probe clarifying protocol used only when the workspace is verified empty (greenfield setup),
 * preventing pointless directory probing turns before any files exist.
 */
export const VOLATILE_CLARIFYING_PROTOCOL_EMPTY_WORKSPACE = [
  "Read-only planning mode is active for this turn.",
  "Do not modify workspace files, create branches, run git commit/push, or write plans into external artifact/markdown files such as implementation_plan.md.",
  "The workspace currently has no existing project files; do NOT invoke shell, terminal, or command-execution tools (including ls, pwd, find, or cat) to probe an empty directory in this turn — respond directly with inline Markdown text from the prompt context.",
  "Always write the full structured proposal and clarifying options directly in your inline chat reply text, then clarify ambiguous requirements and key trade-offs with concise numbered questions.",
  "Include a short structured '验收标准 / Acceptance Criteria' bullet section (covering key user flows, constraints, and edge cases; include roles and desktop/mobile viewports when relevant) inside your proposal.",
  "Wait for the user's confirmation before executing code edits.",
].join(" ");

/** Selects the read-only clarifying protocol suited for an empty vs existing/unknown workspace. */
export function buildClarifyingProtocol(workspaceState?: WorkspaceProjectState): string {
  return workspaceState === "empty"
    ? VOLATILE_CLARIFYING_PROTOCOL_EMPTY_WORKSPACE
    : VOLATILE_CLARIFYING_PROTOCOL;
}

export interface BriefExchange {
  role: "user" | "assistant";
  text: string;
}

const ATTACHED_TAG_RE =
  /<attached-(?:image|file|video)\b[^>]*?(?:\/>|>[\s\S]*?<\/attached-(?:image|file|video)>)/g;

export function extractAttachmentTags(texts: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of texts) {
    if (!raw) continue;
    for (const match of raw.matchAll(ATTACHED_TAG_RE)) {
      const tag = match[0]?.trim();
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

export function cleanExchangeText(raw: string, maxChars: number): string {
  const cleaned = redactSensitiveText(
    raw
      .replace(/```[\s\S]*?```/g, "[code-block]")
      .replace(ATTACHED_TAG_RE, "[attachment]")
      .replace(/\s+/g, " ")
      .trim(),
  );
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

/** Preserves structured plan layout and short fenced code snippets (<= 600 chars) for isolated execution handoff. */
export function cleanConfirmedPlanText(raw: string, maxChars = 3_600): string {
  const withBoundedBlocks = redactSensitiveText(raw)
    .replace(ATTACHED_TAG_RE, "[attachment]")
    .replace(/```[\s\S]*?```/g, (block) => (block.length <= 600 ? block : "[code-block truncated]"));
  const normalized = withBoundedBlocks
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars)}…` : normalized;
}

/** Extracts up to 8 concise acceptance criteria bullets from the clarifying plan and user requirements. */
export function extractAcceptanceCriteria(planText: string, userRequirements: readonly string[]): string[] {
  const lines = planText.split(/\r?\n/);
  const headingRe =
    /^\s*(?:#{1,4}\s*|\*{2})?(?:验收标准|验收要点|验证清单|验证要点|Acceptance\s+Criteria|Verification\s+Checklist)(?:\s*\/\s*(?:验收标准|Acceptance\s+Criteria|Verification\s+Checklist))?(?:\*{2})?\s*[:：]?\s*$/i;
  const inlineHeadingRe =
    /^\s*(?:#{1,4}\s*|\*{2})?(?:验收标准|验收要点|验证清单|验证要点|Acceptance\s+Criteria|Verification\s+Checklist)(?:\s*\/\s*(?:验收标准|Acceptance\s+Criteria|Verification\s+Checklist))?(?:\*{2})?\s*[:：]\s*(.+)$/i;
  const anyHeadingRe = /^\s*(?:#{1,4}\s+\S|\*{2}[^*\n]{2,60}\*{2}\s*[:：]?\s*$)/;
  const bulletRe = /^\s*(?:[-*•]|\d+[.)、]|\[\s?[xX ]?\])\s+(.+)$/;
  const labeledLineRe = /^\s*(?:\*\*[^*\n]{2,32}\*\*|[^:：\n]{2,24})[:：]\s*(.+)$/;

  const extracted: string[] = [];
  const seen = new Set<string>();
  const pushItem = (raw: string) => {
    const cleaned = cleanExchangeText(
      raw.replace(/^\[\s?[xX ]?\]\s*/, "").replace(/\*{1,2}([^*]+)\*{1,2}/g, "$1"),
      160,
    );
    if (cleaned.length < 4 || seen.has(cleaned)) return;
    seen.add(cleaned);
    extracted.push(cleaned);
  };

  let inCriteriaSection = false;
  for (const line of lines) {
    const inlineMatch = inlineHeadingRe.exec(line);
    if (inlineMatch) {
      inCriteriaSection = true;
      if (inlineMatch[1]) pushItem(inlineMatch[1]);
      continue;
    }
    if (headingRe.test(line)) {
      inCriteriaSection = true;
      continue;
    }
    if (inCriteriaSection) {
      const trimmedLine = line.trim();
      if (!trimmedLine) {
        if (extracted.length > 0) inCriteriaSection = false;
        continue;
      }
      if (anyHeadingRe.test(line) || /[?？]\s*$/.test(trimmedLine)) {
        inCriteriaSection = false;
        continue;
      }
      const bm = bulletRe.exec(line);
      if (bm?.[1]) {
        pushItem(bm[1]);
      } else if (labeledLineRe.test(trimmedLine) && trimmedLine.length <= 200) {
        pushItem(trimmedLine);
      } else if (extracted.length > 0) {
        inCriteriaSection = false;
      }
    }
  }

  if (extracted.length === 0) {
    for (const line of lines) {
      const bm = /^\s*(?:\d+[.)、]|[-*•])\s+(.+)$/.exec(line);
      if (bm?.[1]) {
        pushItem(bm[1]);
        if (extracted.length >= 6) break;
      }
    }
  }

  for (const req of userRequirements) {
    if (extracted.length >= 8) break;
    pushItem(req);
  }

  return extracted.slice(0, 8);
}

/** Excludes unanswered user prompts from abandoned isolated executions so decider only sees settled context. */
export function stripAbandonedExchanges(
  exchanges: readonly BriefExchange[],
  abandonedTriggerTexts?: readonly string[],
  stripTrailingUnansweredUser = false,
): BriefExchange[] {
  const abandonedSet = new Set((abandonedTriggerTexts ?? []).map((t) => t.trim()).filter(Boolean));
  const out: BriefExchange[] = [];
  for (let i = 0; i < exchanges.length; i += 1) {
    const entry = exchanges[i]!;
    if (entry.role === "user" && exchanges[i + 1]?.role !== "assistant") {
      const normalized = entry.text.trim();
      const onlyUsersLeft = stripTrailingUnansweredUser && exchanges.slice(i).every((e) => e.role === "user");
      if (abandonedSet.has(normalized) || onlyUsersLeft) {
        continue;
      }
    }
    out.push(entry);
  }
  return out;
}

/** Distills a clean Execution Brief for the ephemeral worker without carrying exploratory noise. */
export function buildExecutionBrief(input: {
  exchanges: readonly BriefExchange[];
  latestUserText: string;
  planAnchor?: { userRequirements: readonly string[]; planText: string; acceptanceCriteria?: readonly string[] } | null;
  acceptanceCriteria?: readonly string[];
  verificationTier?: VerificationTier;
  hasExistingProject?: boolean;
}): string {
  const recent = input.exchanges.slice(-6);
  const cleanLatest = cleanExchangeText(input.latestUserText, 280);
  const anchoredPlan = input.planAnchor?.planText.trim() ?? "";
  const confirmedPlan = anchoredPlan || ([...recent].reverse().find((e) => e.role === "assistant")?.text ?? "");

  const rawReqCandidates =
    anchoredPlan && input.planAnchor && input.planAnchor.userRequirements.length > 0
      ? input.planAnchor.userRequirements
      : recent.filter((e) => e.role === "user").map((e) => e.text);

  const seenReqs = new Set<string>();
  const rawUserPoints: string[] = [];
  for (const text of rawReqCandidates) {
    const cleaned = cleanExchangeText(text, 280);
    if (!cleaned || cleaned === cleanLatest || seenReqs.has(cleaned)) continue;
    seenReqs.add(cleaned);
    rawUserPoints.push(cleaned);
  }
  const userPoints = rawUserPoints.map((point, idx) => `${idx + 1}. ${point}`);
  const criteria = (input.acceptanceCriteria?.length
    ? input.acceptanceCriteria
    : input.planAnchor?.acceptanceCriteria) ?? [];

  const lines =
    input.hasExistingProject === true
      ? [
          "[Isolated Execution Brief — Existing Project Workspace]",
          "Execute the confirmed plan within the existing repository structure and conventions. Inspect referenced files before editing, preserve unrelated code and any pre-existing uncommitted changes, run relevant checks/tests, and return a concise summary of changed files, verification results, and any remaining risks.",
        ]
      : [
          "[Isolated Execution Brief — Clean Workspace Session]",
          "Execute the confirmed plan cleanly, run relevant checks/tests, and return a concise summary of changed files, verification results, and any remaining risks.",
          "When building a standalone UI, dashboard, or management app without real external backend data, seed a few realistic sample items on first load (with an easy way to clear or reset) unless the user asked for an empty initial state.",
        ];
  if (input.verificationTier && input.verificationTier !== "none") {
    lines.push(`[Target Verification Tier: ${input.verificationTier}]`);
  }
  if (userPoints.length > 0) {
    lines.push("", "User Requirements & Clarifications:", ...userPoints);
  }
  if (confirmedPlan.trim()) {
    lines.push("", "Confirmed Plan:", cleanConfirmedPlanText(confirmedPlan, 3_600));
  }
  if (criteria.length > 0) {
    lines.push(
      "",
      "Acceptance Criteria (verified automatically after completion):",
      ...criteria.map((item, idx) => `${idx + 1}. ${item}`),
    );
  }
  lines.push("", "Final Confirmation:", cleanExchangeText(input.latestUserText, 600));
  const attachmentTags = extractAttachmentTags([
    ...(input.planAnchor?.userRequirements ?? []),
    ...recent.filter((e) => e.role === "user").map((e) => e.text),
    input.latestUserText,
  ]);
  if (attachmentTags.length > 0) {
    lines.push("", "Attached Files (read directly from these paths):", ...attachmentTags);
  }
  return lines.join("\n");
}

/** Builds a strictly read-only audit prompt for independent L2 full-signoff evaluation. */
export function buildVerificationAuditPrompt(input: {
  userRequirements: readonly string[];
  acceptanceCriteria: readonly string[];
  changedFiles: readonly string[];
  fileExcerpts: ReadonlyArray<{ path: string; excerpt: string }>;
  l1Checks: readonly VerificationCheckItem[];
  workerReplyText: string;
}): string {
  const payload = {
    userRequirements: input.userRequirements.slice(-6).map((r) => cleanExchangeText(r, 240)),
    acceptanceCriteria: input.acceptanceCriteria.slice(0, 8).map((c) => cleanExchangeText(c, 180)),
    changedFiles: input.changedFiles.slice(0, 20),
    l1Checks: input.l1Checks,
    workerSummary: cleanExchangeText(input.workerReplyText, 1_400),
    fileExcerpts: input.fileExcerpts.slice(0, 8),
  };
  return [
    "You are an independent read-only software acceptance auditor.",
    "Verify whether the actual changed files and L1 check outputs completely satisfy EVERY user requirement, multi-role workflow, multi-terminal/responsive layout requirement, and acceptance criterion WITHIN THE USER'S REQUESTED ARCHITECTURE.",
    "Strict Scope Rule: NEVER mark verdict='fail' for lacking out-of-scope backend infrastructure (such as remote servers, SQL databases, multi-user authentication backends, or server-side audit databases) when the user explicitly asked for a single-file/standalone HTML app, client-side SPA, localStorage persistence, or local CLI/script. For client-only/localStorage apps, verify client-side role switching/visibility/self-approval safeguards (e.g., whether multiple admins or non-deadlocked approval paths exist when admins can create requests), state transitions, persistence/error handling, and desktop/mobile responsiveness.",
    "When auditing changes inside an existing project, focus on whether the changed files and worker summary satisfy the requested scope and integrate cleanly with existing conventions without flagging unrelated unchanged files.",
    "Only mark verdict='fail' with concrete gaps when user-requested features, workflows, role flows, persistence, or responsive rules are actually missing, broken, stubbed, or contradicted by the grounded file excerpts — never for speculative enterprise/deployment wishes not asked by the user.",
    "Write summary, check labels, details, and gaps in Simplified Chinese when userRequirements are primarily Chinese; otherwise write in English.",
    "Never invent files or runtime facts not present in the grounded input.",
    'Return STRICT JSON ONLY with shape: {"verdict":"pass"|"fail","summary":string,"checks":[{"id":string,"label":string,"category":"requirement"|"role_flow"|"viewport"|"runtime","status":"pass"|"fail"|"warn","detail":string}],"gaps":string[]}',
    "Input JSON:",
    JSON.stringify(payload),
  ].join("\n\n");
}

/** Builds a targeted rework prompt sent back to the retained isolated worker when verification fails. */
export function buildVerificationReworkPrompt(
  report: VerificationReport,
  acceptanceCriteria: readonly string[],
): string {
  const failedChecks = report.checks
    .filter((c) => c.status === "fail")
    .map((c) => `- [${c.category}] ${c.label}${c.detail ? `: ${c.detail}` : ""}`);
  const gaps = report.gaps.map((g) => `- ${g}`);
  const lines = [
    `[Automated Verification Failed — Rework Round ${report.round}]`,
    `Summary: ${report.summary}`,
  ];
  if (failedChecks.length > 0) {
    lines.push("", "Failed Checks:", ...failedChecks);
  }
  if (gaps.length > 0) {
    lines.push("", "Identified Gaps:", ...gaps);
  }
  if (acceptanceCriteria.length > 0) {
    lines.push("", "Acceptance Criteria:", ...acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`));
  }
  lines.push(
    "",
    "Fix ALL failing checks and gaps directly in the existing workspace files, re-run syntax/self checks, and summarize exact fixes and updated files.",
  );
  return lines.join("\n");
}

/** Summarizes the pre-reset thread context in case the user clicks "Resend with prior context". */
export function buildPriorContextSummary(exchanges: readonly BriefExchange[]): string {
  const recent = exchanges.slice(-4);
  if (recent.length === 0) return "";
  return recent
    .map((item) => `${item.role === "user" ? "User" : "Assistant"}: ${cleanExchangeText(item.text, 260)}`)
    .join("\n");
}
