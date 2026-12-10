import { registerFeatureEval } from "./registry";

registerFeatureEval({
  featureKey: "session-lifecycle",
  quickTags: [
    "eval.tags.wrongClarify",
    "eval.tags.missedClarify",
    "eval.tags.wrongFresh",
    "eval.tags.lostConstraint",
    "eval.tags.resumeFailed",
    "eval.tags.compactLost",
    "eval.tags.overthinking",
    "eval.tags.underthinking",
    "eval.tags.tooSlow",
    "eval.tags.great",
  ],
  collectContext: ({ kind, botId, threadId, mode }) => ({ kind, botId, threadId, mode }),
});

export {
  configureHarnessUi,
  resetHarnessUiForTest,
  setHarnessLocale,
  type HarnessApiFn,
  type HarnessUiHostBinding,
} from "./transport";
export { AutoFreshActions } from "./AutoFreshActions";
export { LifecycleCompactionExtras, LifecycleComposerDock } from "./ChatLifecycleSlots";
export { ClarifyingBadge } from "./ClarifyingBadge";
export {
  closeFeatureEvalModal,
  FeatureEvalModal,
  FeatureEvalModalHost,
  openFeatureEvalModal,
  resetFeatureEvalModalForTest,
} from "./FeatureEvalModal";
export { FeatureEvalTrigger, useMessageEvalAction } from "./FeatureEvalTrigger";
export { formatIsolatedStep, IsolatedTaskCard } from "./IsolatedTaskCard";
export {
  abandonIsolatedTask,
  acceptIsolatedTask,
  fetchFeatureEvalAssignments,
  fetchLifecycleState,
  reverifyIsolatedTask,
  setBotLifecycleEnabled,
  skipClarifyPhase,
  stopIsolatedTask,
  submitFeatureEvalFeedback,
  undoAutoFresh,
  updateLifecycleToggles,
} from "./api";
export { HarnessModelMenuRow, PaceGateModelMenuRow } from "./HarnessModelMenuRow";
export { tLifecycle, useLifecycleLocale } from "./i18n";
export {
  getFeatureEvalAssignment,
  getFeatureEvalRegistration,
  loadFeatureEvalAssignments,
  registerFeatureEval,
  resetFeatureEvalRegistryForTest,
  setFeatureEvalAssignments,
  useFeatureEvalAssignment,
} from "./registry";
export {
  applyLifecycleRuntimeEvent,
  getBotLifecycleEnabled,
  getThreadLifecycleSnapshot,
  hydrateBotLifecycleEnabled,
  hydrateThreadLifecycle,
  isBotLifecycleSaving,
  resetLifecycleClientStateForTest,
  setBotLifecycleEnabledLocal,
  setThreadLifecycleSnapshot,
  toggleBotLifecycleEnabled,
  useBotLifecycleEnabled,
  useThreadLifecycle,
} from "./state";
