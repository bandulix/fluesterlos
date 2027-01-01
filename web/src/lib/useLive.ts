import { useCallback, useEffect, useRef, useState } from "react";
import { api, API_BASE, LivePayload } from "./api";
import { clockOffset } from "./bidLogic";

export type LiveConnectionState = "connecting" | "live" | "reconnecting" | "offline";

export type BidFlash = {
  amount: number;
  itemId: string;
  itemTitle: string;
  guestName: string;
  createdAt: string;
  extended?: boolean;
  endsAt?: string;
  extensionSeconds?: number;
};

export type AntiSnipeNotice = {
  endsAt: string;
  extensionSeconds: number;
  itemId: string;
  itemTitle: string;
  createdAt: string;
};

export type PledgeFlash = {
  pledgeId: string;
  needId: string;
  amount: number;
  units: number | null;
  anonymous: boolean;
  guestName: string;
  text: string;
  createdAt: string;
  hitTarget: boolean;
  fullyFunded: boolean;
  raised: number;
};

export type ProjectPledgeFlash = {
  pledgeId: string;
  gewerkId: string;
  gewerkTitle: string;
  copyKey?: string | null;
  amount: number;
  anonymous: boolean;
  guestName: string;
  funded: boolean;
  gewerkPercent: number;
  projectPercent: number;
  projectRaised: number;
  projectTarget: number;
  createdAt: string;
};

export type ResyncTarget = {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
};

/**
 * Attaches weak-WiFi auto-resync listeners:
 * - `window` `online` -> immediately refreshes & clears offline state
 * - `window` `offline` -> marks offline
 * - `document` `visibilitychange` (returning to visible tab) -> immediately refreshes
 */
export function attachLiveResyncListeners(opts: {
  win?: ResyncTarget | null;
  doc?: (ResyncTarget & { visibilityState?: string }) | null;
  onRefresh: () => void;
  onOnline?: () => void;
  onOffline?: () => void;
}): () => void {
  const { win, doc, onRefresh, onOnline, onOffline } = opts;
  const handleOnline = () => {
    onOnline?.();
    onRefresh();
  };
  const handleOffline = () => {
    onOffline?.();
  };
  const handleVisibility = () => {
    if (doc?.visibilityState === "visible") {
      onRefresh();
    }
  };
  win?.addEventListener("online", handleOnline);
  win?.addEventListener("offline", handleOffline);
  doc?.addEventListener("visibilitychange", handleVisibility);
  return () => {
    win?.removeEventListener("online", handleOnline);
    win?.removeEventListener("offline", handleOffline);
    doc?.removeEventListener("visibilitychange", handleVisibility);
  };
}

export function useLive(code: string | undefined) {
  const [live, setLive] = useState<LivePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<LiveConnectionState>(() =>
    typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "connecting",
  );
  const [flashKey, setFlashKey] = useState(0);
  const [lastBid, setLastBid] = useState<BidFlash | null>(null);
  const [lastPledge, setLastPledge] = useState<PledgeFlash | null>(null);
  const [pledgeKey, setPledgeKey] = useState(0);
  const [lastProjectPledge, setLastProjectPledge] = useState<ProjectPledgeFlash | null>(null);
  const [projectPledgeKey, setProjectPledgeKey] = useState(0);
  const [lastExtension, setLastExtension] = useState<AntiSnipeNotice | null>(null);
  const [extendedKey, setExtendedKey] = useState(0);
  // Server clock minus device clock, refreshed with every update (countdowns use server time).
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const wasDisconnectedRef = useRef(false);
  const inFlightRefreshRef = useRef<Promise<void> | null>(null);

  const applyPayload = useCallback((data: LivePayload) => {
    setClockOffsetMs(clockOffset(data.serverNow, Date.now()));
    setLive(data);
    setError(null);
    setConnectionState("live");
  }, []);

  const refresh = useCallback(async () => {
    if (!code) return;
    if (inFlightRefreshRef.current) return inFlightRefreshRef.current;
    const req = api<LivePayload>(`/api/events/${encodeURIComponent(code)}`)
      .then((data) => {
        applyPayload(data);
      })
      .catch(() => {
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          setConnectionState("offline");
        } else {
          setConnectionState("reconnecting");
        }
      })
      .finally(() => {
        inFlightRefreshRef.current = null;
      });
    inFlightRefreshRef.current = req;
    return req;
  }, [code, applyPayload]);

  useEffect(() => {
    if (!code) return;
    let es: EventSource | null = null;
    let cancelled = false;
    wasDisconnectedRef.current = false;
    const url = `${API_BASE}/api/events/${encodeURIComponent(code)}/stream`;
    try {
      es = new EventSource(url, { withCredentials: true } as EventSourceInit);
      es.onopen = () => {
        if (cancelled) return;
        const reconnected = wasDisconnectedRef.current;
        wasDisconnectedRef.current = false;
        setError(null);
        setConnectionState("live");
        if (reconnected) {
          void refresh();
        }
      };
      es.addEventListener("update", (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as LivePayload;
          if (!cancelled) applyPayload(data);
        } catch { /* ignore */ }
      });
      es.addEventListener("bid", (ev) => {
        try {
          const bid = JSON.parse((ev as MessageEvent).data) as BidFlash;
          setLastBid(bid);
          setFlashKey((k) => k + 1);
          if (bid.extended && bid.endsAt) {
            setLastExtension({
              endsAt: bid.endsAt,
              extensionSeconds: bid.extensionSeconds ?? 120,
              itemId: bid.itemId,
              itemTitle: bid.itemTitle,
              createdAt: bid.createdAt,
            });
            setExtendedKey((k) => k + 1);
            setLive((cur) =>
              cur ? { ...cur, event: { ...cur.event, endsAt: bid.endsAt! } } : cur,
            );
          }
        } catch { /* ignore */ }
      });
      es.addEventListener("pledge", (ev) => {
        try {
          const pledge = JSON.parse((ev as MessageEvent).data) as PledgeFlash;
          setLastPledge(pledge);
          setPledgeKey((k) => k + 1);
        } catch { /* ignore */ }
      });
      es.addEventListener("project_pledge", (ev) => {
        try {
          const pledge = JSON.parse((ev as MessageEvent).data) as ProjectPledgeFlash;
          setLastProjectPledge(pledge);
          setProjectPledgeKey((k) => k + 1);
        } catch { /* ignore */ }
      });
      es.onerror = () => {
        if (cancelled) return;
        wasDisconnectedRef.current = true;
        setError("Live connection interrupted — retrying…");
        setConnectionState(
          typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "reconnecting",
        );
      };
    } catch (e) {
      setError((e as Error).message);
      setConnectionState("reconnecting");
    }

    const detach = attachLiveResyncListeners({
      win: typeof window !== "undefined" ? window : null,
      doc: typeof document !== "undefined" ? document : null,
      onRefresh: () => {
        if (!cancelled) void refresh();
      },
      onOnline: () => {
        if (!cancelled) setConnectionState("reconnecting");
      },
      onOffline: () => {
        if (!cancelled) {
          wasDisconnectedRef.current = true;
          setConnectionState("offline");
        }
      },
    });

    return () => {
      cancelled = true;
      detach();
      es?.close();
    };
  }, [code, refresh, applyPayload]);

  return {
    live,
    error,
    connectionState,
    refresh,
    flashKey,
    lastBid,
    lastPledge,
    pledgeKey,
    lastProjectPledge,
    projectPledgeKey,
    lastExtension,
    extendedKey,
    clockOffsetMs,
  };
}
