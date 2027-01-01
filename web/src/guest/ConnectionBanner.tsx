import type { LiveConnectionState } from "../lib/useLive";
import { t } from "../i18n";

/** Subtle offline / reconnecting status banner for weak venue Wi-Fi. */
export function ConnectionBanner({
  state,
  onRetry,
}: {
  state: LiveConnectionState;
  onRetry: () => void;
}) {
  if (state !== "offline" && state !== "reconnecting") return null;
  return (
    <div
      className={`g-conn-banner${state === "offline" ? " is-offline" : " is-reconnecting"}`}
      role="status"
      aria-live="polite"
    >
      <span className="g-conn-dot" aria-hidden="true" />
      <span className="g-conn-text">
        {state === "offline" ? t("app.offline") : t("app.reconnectingBanner")}
      </span>
      <button type="button" className="g-conn-retry" onClick={onRetry}>
        {t("app.retryNow")}
      </button>
    </div>
  );
}
