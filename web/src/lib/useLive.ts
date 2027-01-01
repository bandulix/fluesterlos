import { useEffect, useState } from "react";
import { API_BASE, LivePayload } from "./api";
import { clockOffset } from "./bidLogic";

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

export function useLive(code: string | undefined) {
  const [live, setLive] = useState<LivePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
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

  useEffect(() => {
    if (!code) return;
    let es: EventSource | null = null;
    let cancelled = false;
    const url = `${API_BASE}/api/events/${encodeURIComponent(code)}/stream`;
    try {
      es = new EventSource(url, { withCredentials: true } as EventSourceInit);
      es.addEventListener("update", (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as LivePayload;
          setClockOffsetMs(clockOffset(data.serverNow, Date.now()));
          setLive(data);
          setError(null);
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
        if (!cancelled) setError("Live connection interrupted — retrying…");
      };
    } catch (e) {
      setError((e as Error).message);
    }
    return () => {
      cancelled = true;
      es?.close();
    };
  }, [code]);

  return {
    live,
    error,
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
