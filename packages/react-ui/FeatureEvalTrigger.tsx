import { useState, type ReactNode } from "react";
import { FlaskConical } from "lucide-react";
import type { FeatureEvalTargetKind } from "../shared/contracts";
import { FeatureEvalModal, hasFeatureEvalModalHost, openFeatureEvalModal } from "./FeatureEvalModal";
import { tLifecycle, useLifecycleLocale } from "./i18n";
import { useFeatureEvalAssignment } from "./registry";

export interface FeatureEvalTriggerProps {
  featureKey: string;
  targetKind: FeatureEvalTargetKind;
  botId: string;
  threadId: string;
  className?: string;
}

export interface EvalMenuActionItem {
  key: string;
  icon: ReactNode;
  label: string;
  onSelect: () => void;
}

/**
 * Returns a `MessageActions` dropdown item when Admin explicitly enabled `evalMode`
 * for this signed-in account, keeping message bubbles visually clean.
 */
export function useMessageEvalAction(botId: string, threadId: string, enabled: boolean): EvalMenuActionItem[] {
  useLifecycleLocale();
  const assignment = useFeatureEvalAssignment("session-lifecycle", { autoLoad: enabled });
  if (!enabled || !assignment?.evalMode) return [];
  return [
    {
      key: "feature-eval",
      icon: <FlaskConical size={16} strokeWidth={1.5} />,
      label: tLifecycle("eval.menuAction"),
      onSelect: () => {
        openFeatureEvalModal({
          assignment,
          targetKind: "message",
          botId,
          threadId,
        });
      },
    },
  ];
}

/**
 * Renders an inline evaluation trigger ONLY when Admin explicitly enabled `evalMode`
 * for the current user's account on `featureKey`. Zero UI noise for normal users.
 */
export function FeatureEvalTrigger({
  featureKey,
  targetKind,
  botId,
  threadId,
  className = "",
}: FeatureEvalTriggerProps) {
  useLifecycleLocale();
  const assignment = useFeatureEvalAssignment(featureKey);
  const [localOpen, setLocalOpen] = useState(false);

  if (!assignment || !assignment.evalMode) return null;

  const handleOpen = () => {
    if (hasFeatureEvalModalHost()) {
      openFeatureEvalModal({
        assignment,
        targetKind,
        botId,
        threadId,
      });
      return;
    }
    setLocalOpen(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={handleOpen}
        data-testid={`feature-eval-trigger-${featureKey}-${targetKind}`}
        title={`${tLifecycle("eval.title")} · ${assignment.releaseVersion}`}
        className={`inline-flex w-fit shrink-0 self-start items-center gap-1 rounded-md border border-hairline/50 bg-panel px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:border-accent/60 hover:text-accent ${className}`}
      >
        <FlaskConical size={11} />
        <span>{tLifecycle("eval.trigger")}</span>
      </button>
      {localOpen && (
        <FeatureEvalModal
          assignment={assignment}
          targetKind={targetKind}
          botId={botId}
          threadId={threadId}
          onClose={() => setLocalOpen(false)}
        />
      )}
    </>
  );
}
