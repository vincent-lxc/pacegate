// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeLifecycleLocale,
  AutoFreshActions,
  ClarifyingBadge,
  configureHarnessUi,
  FeatureEvalModalHost,
  formatIsolatedStep,
  HarnessModelMenuRow,
  IsolatedTaskCard,
  LIFECYCLE_LOCALE_PACKS,
  normalizeLifecycleLocale,
  resetFeatureEvalModalForTest,
  resetFeatureEvalRegistryForTest,
  resetHarnessUiForTest,
  resetLifecycleClientStateForTest,
  setFeatureEvalAssignments,
  setHarnessLocale,
  setThreadLifecycleSnapshot,
  SUPPORTED_LIFECYCLE_LOCALES,
  tLifecycle,
  type LifecycleLocale,
  type LifecycleLocaleKey,
} from "../../packages/react-ui";

const REACT_UI_DIR = path.resolve(import.meta.dirname, "../../packages/react-ui");
const LOCALES_DIR = path.join(REACT_UI_DIR, "locales");

// Characters that have distinct Traditional counterparts and must not leak into zh-Hant.
const SIMPLIFIED_ONLY_RE =
  /[这为说读规划过执续动检验实签补闭开进细节复项响设独审确辑档测变网应运报馈记错缩啰浅畅优机编统压遗误会话请点选评议刚处态视资链暂洁净弃调试仅录败]/;

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
}

function readLocaleFile(name: string): Record<string, string> {
  return JSON.parse(readFileSync(path.join(LOCALES_DIR, `${name}.json`), "utf8")) as Record<string, string>;
}

describe("react-ui i18n & Tier-1 locale alignment", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetHarnessUiForTest();
    configureHarnessUi({
      api: vi.fn(async (reqPath: string) => {
        if (reqPath.startsWith("/api/ext/session-lifecycle/state")) {
          return {
            toggles: { enabled: true },
            metrics: {},
            botId: "b1",
            botEnabled: true,
          };
        }
        return {};
      }) as never,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetLifecycleClientStateForTest();
    resetFeatureEvalRegistryForTest();
    resetFeatureEvalModalForTest();
    resetHarnessUiForTest();
  });

  it("maintains 100% key, placeholder, and translation completeness across en, zh-Hans, and zh-Hant", () => {
    expect(SUPPORTED_LIFECYCLE_LOCALES).toEqual(["en", "zh-Hans", "zh-Hant"]);
    expect(Object.keys(LIFECYCLE_LOCALE_PACKS)).toEqual(["en", "zh-Hans", "zh-Hant"]);
    expect(existsSync(path.join(LOCALES_DIR, "zh.json"))).toBe(false);

    const diskPacks: Record<LifecycleLocale, Record<string, string>> = {
      en: readLocaleFile("en"),
      "zh-Hans": readLocaleFile("zh-Hans"),
      "zh-Hant": readLocaleFile("zh-Hant"),
    };

    const enKeys = Object.keys(diskPacks.en);
    expect(enKeys).toHaveLength(88);

    for (const locale of SUPPORTED_LIFECYCLE_LOCALES) {
      const pack = diskPacks[locale];
      expect(Object.keys(pack)).toEqual(enKeys);
      expect(LIFECYCLE_LOCALE_PACKS[locale]).toEqual(pack);
    }

    for (const key of enKeys) {
      const enVal = diskPacks.en[key]!;
      const hansVal = diskPacks["zh-Hans"][key]!;
      const hantVal = diskPacks["zh-Hant"][key]!;

      expect(enVal.trim().length, `en empty at ${key}`).toBeGreaterThan(0);
      expect(hansVal.trim().length, `zh-Hans empty at ${key}`).toBeGreaterThan(0);
      expect(hantVal.trim().length, `zh-Hant empty at ${key}`).toBeGreaterThan(0);

      // Zero English fallback in Chinese packs.
      expect(hansVal, `zh-Hans fell back to en at ${key}`).not.toBe(enVal);
      expect(hantVal, `zh-Hant fell back to en at ${key}`).not.toBe(enVal);

      // Zero Simplified-only characters in Traditional Chinese pack.
      expect(SIMPLIFIED_ONLY_RE.test(hantVal), `zh-Hant contains Simplified char at ${key}: ${hantVal}`).toBe(false);

      // Placeholder parity across all 3 locales.
      const enPlaceholders = extractPlaceholders(enVal);
      expect(extractPlaceholders(hansVal), `zh-Hans placeholder mismatch at ${key}`).toEqual(enPlaceholders);
      expect(extractPlaceholders(hantVal), `zh-Hant placeholder mismatch at ${key}`).toEqual(enPlaceholders);
    }

    // Verify every tLifecycle(...) and eval.tags.* key referenced in packages/react-ui exists in all 3 packs.
    const referencedKeys = new Set<string>();
    const sourceFiles = readdirSync(REACT_UI_DIR).filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"));
    for (const fileName of sourceFiles) {
      const src = readFileSync(path.join(REACT_UI_DIR, fileName), "utf8");
      for (const match of src.matchAll(/\btLifecycle\(\s*"([^"]+)"/g)) {
        referencedKeys.add(match[1]!);
      }
      for (const match of src.matchAll(/"(eval\.tags\.[^"]+)"/g)) {
        referencedKeys.add(match[1]!);
      }
    }
    expect(referencedKeys.size).toBeGreaterThan(0);
    for (const key of referencedKeys) {
      for (const locale of SUPPORTED_LIFECYCLE_LOCALES) {
        expect(Object.hasOwn(diskPacks[locale], key), `${locale} missing referenced key ${key}`).toBe(true);
      }
    }
  });

  it("normalizes cross-platform BCP-47 / POSIX locale tags uniformly with legacy zh/zh-CN compatibility", () => {
    const enCases = ["en", "EN", "en-US", "en-GB", "en_AU", "en-US.UTF-8"];
    for (const tag of enCases) {
      expect(normalizeLifecycleLocale(tag), tag).toBe("en");
    }

    const hansCases = [
      "zh",
      "ZH",
      "zh-CN",
      "zh-cn",
      "zh_CN",
      "zh-SG",
      "zh_SG",
      "zh-Hans",
      "zh-hans",
      "zh-Hans-CN",
      "zh-Hans-SG",
      "zh-Hans-TW",
      "zh-Hans-HK",
      "zh_CN.UTF-8",
      "zh-CN-u-ca-gregory",
      "zh-CN-x-tw",
    ];
    for (const tag of hansCases) {
      expect(normalizeLifecycleLocale(tag), tag).toBe("zh-Hans");
    }

    const hantCases = [
      "zh-Hant",
      "zh-hant",
      "zh-Hant-TW",
      "zh-Hant-HK",
      "zh-Hant-MO",
      "zh-Hant-CN",
      "zh_Hant_TW",
      "zh-TW",
      "zh-tw",
      "zh_TW",
      "zh-HK",
      "zh-hk",
      "zh-MO",
      "zh-mo",
      "zh_TW.UTF-8",
      "zh-TW-u-nu-latn",
    ];
    for (const tag of hantCases) {
      expect(normalizeLifecycleLocale(tag), tag).toBe("zh-Hant");
    }

    const fallbackCases: Array<string | null | undefined> = [
      "",
      "   ",
      undefined,
      null,
      "ja",
      "ja-JP",
      "ko-KR",
      "fr-FR",
      "de",
      "es",
      "zhxyz",
      "chinese",
    ];
    for (const tag of fallbackCases) {
      expect(normalizeLifecycleLocale(tag), String(tag)).toBe("en");
    }

    // Explicit locale override on tLifecycle does not mutate global host locale.
    setHarnessLocale("en");
    expect(tLifecycle("clarifying.badge", undefined, "zh-TW")).toBe("唯讀規劃中");
    expect(tLifecycle("clarifying.badge", undefined, "zh-CN")).toBe("只读规划中");
    expect(tLifecycle("isolated.checksPassed", { passed: 3, total: 4 }, "zh-Hant")).toBe("3/4 項核對通過");
    expect(activeLifecycleLocale()).toBe("en");
  });

  it("formats isolated steps cleanly across en, zh-Hans, and zh-Hant with locale-appropriate separators", () => {
    setHarnessLocale("en");
    expect(formatIsolatedStep("File index.html")).toBe("Editing files: index.html");
    expect(formatIsolatedStep("curl -sS http://127.0.0.1:9222/json/version")).toBe(
      "Run command: curl -sS http://127.0.0.1:9222/json/vers…",
    );

    setHarnessLocale("zh-Hans");
    expect(formatIsolatedStep("File index.html")).toBe("编辑文件：index.html");
    expect(formatIsolatedStep("curl -sS http://127.0.0.1:9222/json/version")).toBe(
      "执行命令：curl -sS http://127.0.0.1:9222/json/vers…",
    );

    setHarnessLocale("zh-Hant");
    expect(formatIsolatedStep("write")).toBe("編輯檔案");
    expect(formatIsolatedStep("todo_write")).toBe("更新任務清單");
    expect(formatIsolatedStep("File index.html")).toBe("編輯檔案：index.html");
    expect(formatIsolatedStep("curl -sS http://127.0.0.1:9222/json/version")).toBe(
      "執行指令：curl -sS http://127.0.0.1:9222/json/vers…",
    );
  });

  it("renders all lifecycle widgets in zh-Hant and reacts live to host locale binding changes", async () => {
    let hostLocale = "zh";
    const listeners = new Set<() => void>();
    configureHarnessUi({
      activeLocale: () => hostLocale,
      subscribeLocale: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    });
    const switchHostLocale = async (next: string) => {
      hostLocale = next;
      await act(async () => {
        for (const cb of listeners) cb();
      });
    };

    setFeatureEvalAssignments([
      { featureKey: "session-lifecycle", enabled: true, evalMode: true, releaseVersion: "0.2.0", config: {} },
    ]);
    setThreadLifecycleSnapshot({
      threadId: "t-hant",
      phase: "clarifying",
      clarifyingRounds: 1,
      turnsSinceFreshOrCompact: 1,
      lastDecision: {
        at: 1,
        layer: "layer1a_edge",
        provider: "workersai",
        model: "edge-decider",
        latencyMs: 120,
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.9,
        topicShiftP: 0.1,
        action: "enter_clarifying",
        autoRoute: {
          applied: true,
          scope: "intra_thread_effort",
          difficulty: "complex",
          difficultyP: 0.85,
          targetModel: "gpt-4.1",
          targetEffort: "low",
          reason: "intra_thread_effort:complex->low",
        },
      },
      isolatedTask: {
        mainThreadId: "t-hant",
        workerThreadId: "w-hant",
        brief: "Verify i18n",
        status: "awaiting_acceptance",
        verificationTier: "full_signoff",
        verificationReport: {
          tier: "full_signoff",
          verdict: "pass",
          round: 1,
          maxAutoFixRounds: 2,
          auditorProvider: "deterministic_fallback",
          summary: "Deterministic fallback",
          checks: [
            { id: "artifact", label: "Workspace artifacts", category: "artifact", status: "pass" },
            { id: "syntax", label: "Syntax", category: "syntax", status: "pass" },
          ],
          gaps: [],
          evaluatedAt: 2,
        },
        recentSteps: ["File app.tsx"],
        updatedAt: 2,
      },
      autoFresh: {
        threadId: "t-hant",
        dividerMessageId: "div-hant",
        originalUserText: "New task",
        priorSummary: "Old task",
        createdAt: 3,
      },
    });

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(ClarifyingBadge, { botId: "b1", threadId: "t-hant" }),
          createElement(IsolatedTaskCard, { botId: "b1", threadId: "t-hant" }),
          createElement(AutoFreshActions, { botId: "b1", threadId: "t-hant", messageId: "div-hant" }),
          createElement(HarnessModelMenuRow, { botId: "b1", threadId: "t-hant" }),
          createElement(FeatureEvalModalHost),
        ),
      );
    });

    // Legacy "zh" -> zh-Hans
    expect(container.querySelector('[data-testid="clarifying-badge"]')?.textContent).toContain("只读规划中");
    expect(container.querySelector("[data-harness-toggle]")?.textContent).toContain("智能编排");

    // Legacy "zh-CN" -> zh-Hans
    await switchHostLocale("zh-CN");
    expect(container.querySelector('[data-testid="clarifying-badge"]')?.textContent).toContain("只读规划中");

    // Host lowercase "zh-tw" -> zh-Hant
    await switchHostLocale("zh-tw");
    expect(activeLifecycleLocale()).toBe("zh-Hant");
    expect(container.querySelector('[data-testid="clarifying-badge"]')?.textContent).toContain("唯讀規劃中");
    expect(container.querySelector('[data-testid="clarifying-skip-btn"]')?.textContent).toContain("略過澄清，直接執行");
    expect(container.querySelector('[data-testid="clarifying-route-pill"]')?.textContent).toContain("自動 · gpt-4.1 · low");
    expect(container.querySelector('[data-testid="isolated-task-card"]')?.textContent).toContain(
      "待簽收 · 獨立驗收通過",
    );
    expect(container.querySelector('[data-testid="isolated-checks-count"]')?.textContent).toContain("2/2 項核對通過");
    expect(container.querySelector('[data-testid="isolated-verify-tier-pill"]')?.textContent).toContain("L2 全鏈路");
    expect(container.querySelector('[data-testid="isolated-accept-btn"]')?.textContent).toContain("確認驗收並關閉");
    expect(container.querySelector('[data-testid="isolated-reverify-btn"]')?.textContent).toContain("重新驗收");
    expect(container.querySelector('[data-testid="isolated-abandon-btn"]')?.textContent).toContain("放棄執行");
    expect(container.querySelector('[data-testid="isolated-acceptance-hint"]')?.textContent).toContain(
      "滿意請點選確認驗收",
    );
    expect(container.querySelector('[data-testid="isolated-verify-checks"]')?.textContent).toContain(
      "確定性 L1 驗證已通過，請人工核對後簽收。",
    );
    expect(container.querySelector('[data-testid="isolated-verify-checks"]')?.textContent).toContain("工作區產物落地");
    expect(container.querySelector('[data-testid="isolated-verify-checks"]')?.textContent).toContain("語法與腳本檢查");
    expect(container.querySelector('[data-testid="auto-fresh-actions"]')?.textContent).toContain(
      "已偵測到新任務，開啟全新上下文",
    );
    expect(container.querySelector('[data-testid="auto-fresh-undo-btn"]')?.textContent).toContain("帶回上文重送");
    expect(container.querySelector("[data-harness-toggle]")?.textContent).toContain("智慧編排");
    expect(container.querySelector("[data-harness-toggle]")?.getAttribute("title")).toContain("依目前機器人獨立生效");

    // Switch to "zh-hant" (lowercase) and verify FeatureEvalModal in zh-Hant
    await switchHostLocale("zh-hant");
    const evalTrigger = container.querySelector(
      '[data-testid="feature-eval-trigger-session-lifecycle-message"]',
    ) as HTMLButtonElement;
    expect(evalTrigger.textContent).toContain("評估");
    await act(async () => evalTrigger.click());
    const modal = document.body.querySelector('[data-testid="feature-eval-modal"]') as HTMLElement;
    expect(modal.textContent).toContain("功能評估回饋");
    expect(modal.textContent).toContain("送出回饋");
    expect(modal.textContent).toContain("僅上傳遮罩後的決策中繼資料（不傳聊天原文）");
    expect(modal.textContent).toContain("體驗很好");
    await act(async () => (document.body.querySelector('[data-testid="eval-rating-bad"]') as HTMLButtonElement).click());
    expect(modal.textContent).toContain("誤開新對話");
    expect(modal.textContent).toContain("Brief 漏掉約束");

    // Verify completed card dismiss button uses localized aria-label in zh-Hant
    await act(async () => {
      setThreadLifecycleSnapshot({
        threadId: "t-hant",
        phase: "direct",
        clarifyingRounds: 0,
        turnsSinceFreshOrCompact: 1,
        isolatedTask: {
          mainThreadId: "t-hant",
          workerThreadId: "w-hant",
          brief: "Verify i18n",
          status: "completed",
          recentSteps: [],
          updatedAt: 10,
        },
      });
    });
    const dismissBtn = container.querySelector('[data-testid="isolated-task-card"] button[aria-label="關閉"]');
    expect(dismissBtn).not.toBeNull();

    // Verify "en-US" and unsupported "ja" fallback to English cleanly
    await switchHostLocale("en-US");
    expect(container.querySelector('[data-testid="isolated-task-card"] button[aria-label="Dismiss"]')).not.toBeNull();
    expect(container.querySelector("[data-harness-toggle]")?.textContent).toContain("Smart orchestration");

    await switchHostLocale("ja");
    expect(activeLifecycleLocale()).toBe("en");
    expect(container.querySelector("[data-harness-toggle]")?.textContent).toContain("Smart orchestration");

    // Silence unused type import guard while ensuring LifecycleLocaleKey compiles
    const sampleKey: LifecycleLocaleKey = "isolated.dismiss";
    expect(sampleKey).toBe("isolated.dismiss");
  });
});
