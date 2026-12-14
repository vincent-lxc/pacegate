import { useState } from "react";
import { Compass, Play } from "lucide-react";
import { skipClarifyPhase } from "./api";
import { FeatureEvalTrigger } from "./FeatureEvalTrigger";
import { tLifecycle, useLifecycleLocale } from "./i18n";
import { setThreadLifecycleSnapshot, useThreadLifecycle } from "./state";

export function ClarifyingBadge({ botId, threadId }: { botId: string; threadId: string }) {
  useLifecycleLocale();
  const snapshot = useThreadLifecycle(threadId);
  const [busy, setBusy] = useState(false);

  if (!snapshot || snapshot.phase !== "clarifying") return null;

  const autoRoute = snapshot.lastDecision?.autoRoute;
  const routeLabel =
    autoRoute?.applied && (autoRoute.targetEffort || autoRoute.targetVariant || autoRoute.targetModel)
      ? [autoRoute.targetModel, autoRoute.targetEffort ?? autoRoute.targetVariant].filter(Boolean).join(" · ")
      : null;

  const handleSkip = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await skipClarifyPhase(botId, threadId);
      if (res?.snapshot) setThreadLifecycleSnapshot(res.snapshot);
    } catch {
      // Errors clear when the next turn starts or manual retry is clicked.
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="clarifying-badge"
      className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline/50 bg-panel px-3 py-1.5 text-[12px] text-ink-secondary"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-ink">
        <Compass size={13} className="text-accent" />
        <span>{tLifecycle("clarifying.badge")}</span>
        {routeLabel && (
          <span
            data-testid="clarifying-route-pill"
            className="inline-block max-sm:hidden rounded border border-hairline/40 bg-well px-1.5 py-0.5 text-[10px] font-normal text-ink-secondary"
          >
            {tLifecycle("route.autoPrefix")} · {routeLabel}
          </span>
        )}
      </span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={handleSkip}
          data-testid="clarifying-skip-btn"
          className="inline-flex items-center gap-1 rounded-md border border-accent/40 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent/20 disabled:opacity-50"
        >
          <Play size={10} />
          <span>{tLifecycle("clarifying.skip")}</span>
        </button>
        <FeatureEvalTrigger
          featureKey="session-lifecycle"
          targetKind="message"
          botId={botId}
          threadId={threadId}
        />
      </div>
    </div>
  );
}
