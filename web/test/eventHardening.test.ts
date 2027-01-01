import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiIdempotent, createIdempotencyKey, isTransientError } from "../src/lib/api";
import { attachLiveResyncListeners } from "../src/lib/useLive";
import { gewerkLockReason, isGewerkPledgeLocked, nextOpenTrade } from "../src/lib/projectLogic";
import { setLanguage, t } from "../src/i18n";

describe("Feature Cycle 4: Idempotent retry on weak Wi-Fi", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setLanguage("en");
  });

  it("retries up to 2 times on transient network/5xx errors reusing the exact same Idempotency-Key", async () => {
    const seenKeys: string[] = [];
    const retryAttempts: number[] = [];
    let call = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((async (_url: RequestInfo | URL, init?: RequestInit) => {
      call += 1;
      const headers = new Headers(init?.headers);
      seenKeys.push(headers.get("Idempotency-Key") ?? "");
      if (call === 1) {
        throw new TypeError("Failed to fetch");
      }
      if (call === 2) {
        return new Response(JSON.stringify({ error: "Temporary gateway error" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, idempotentReplay: true, bidId: "bid-99" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);

    const key = createIdempotencyKey();
    const res = await apiIdempotent<{ ok: boolean; idempotentReplay?: boolean; bidId: string }>(
      "/api/events/gala26/bids",
      { method: "POST", body: JSON.stringify({ itemId: "item-1", amount: 1500 }) },
      {
        guestToken: "tok-1",
        idempotencyKey: key,
        maxRetries: 2,
        retryDelaysMs: [0, 0],
        onRetry: (attempt) => retryAttempts.push(attempt),
      },
    );

    expect(res).toEqual({ ok: true, idempotentReplay: true, bidId: "bid-99" });
    expect(call).toBe(3);
    expect(retryAttempts).toEqual([1, 2]);
    expect(seenKeys).toEqual([key, key, key]);
  });

  it("does NOT retry 4xx errors such as 400 (bid too low) or 409 (locked/funded)", async () => {
    let call = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
      call += 1;
      return new Response(JSON.stringify({ error: "This trade is locked by the host" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);

    await expect(
      apiIdempotent(
        "/api/events/gala26/gewerke/g-1/pledges",
        { method: "POST", body: JSON.stringify({ mode: "full" }) },
        { maxRetries: 2, retryDelaysMs: [0, 0] },
      ),
    ).rejects.toThrow("This trade is locked by the host");
    expect(call).toBe(1);

    expect(isTransientError(new TypeError("NetworkError"))).toBe(true);
    expect(isTransientError(Object.assign(new Error("502"), { status: 502 }))).toBe(true);
    expect(isTransientError(Object.assign(new Error("409"), { status: 409 }))).toBe(false);
    expect(isTransientError(Object.assign(new Error("400"), { status: 400 }))).toBe(false);
  });

  it("resyncs on online event and visible visibilitychange, tracks offline, and detaches cleanly", () => {
    const winListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const docListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const win = {
      addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    const doc = {
      visibilityState: "hidden",
      addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    const onRefresh = vi.fn();
    const onOnline = vi.fn();
    const onOffline = vi.fn();
    const detach = attachLiveResyncListeners({ win, doc, onRefresh, onOnline, onOffline });

    const fire = (map: Map<string, Set<EventListenerOrEventListenerObject>>, type: string) => {
      for (const fn of map.get(type) ?? []) {
        if (typeof fn === "function") fn({} as Event);
        else fn.handleEvent({} as Event);
      }
    };

    fire(winListeners, "offline");
    expect(onOffline).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(0);

    fire(winListeners, "online");
    expect(onOnline).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Hidden tab does not refresh
    doc.visibilityState = "hidden";
    fire(docListeners, "visibilitychange");
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Returning to visible tab refreshes immediately
    doc.visibilityState = "visible";
    fire(docListeners, "visibilitychange");
    expect(onRefresh).toHaveBeenCalledTimes(2);

    detach();
    fire(winListeners, "online");
    fire(docListeners, "visibilitychange");
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });
});

describe("Feature Cycle 4: Manual Gewerk lock, host emergency UI & localized retry copy", () => {
  afterEach(() => setLanguage("en"));

  it("distinguishes host-locked vs 100%-funded Gewerke and skips locked trades in nextOpenTrade", () => {
    expect(gewerkLockReason({ funded: false, remaining: 5000, locked: false })).toBeNull();
    expect(gewerkLockReason({ funded: false, remaining: 5000, locked: true })).toBe("host_locked");
    expect(gewerkLockReason({ funded: true, remaining: 0, locked: false })).toBe("funded");
    expect(isGewerkPledgeLocked({ funded: false, remaining: 5000, locked: true })).toBe(true);

    const next = nextOpenTrade([
      { id: "locked-high", remaining: 1000, percent: 90, locked: true },
      { id: "open-mid", remaining: 5000, percent: 50, locked: false },
      { id: "funded", remaining: 0, percent: 100, locked: false },
    ]);
    expect(next?.id).toBe("open-mid");
  });

  it("wires localized retrying/offline strings, ConnectionBanner, host typo-bid cancel, and Gewerk lock toggle", () => {
    setLanguage("en");
    expect(t("app.retrying")).toBe("Retrying connection…");
    expect(t("project.lockedBadge")).toBe("Locked");
    setLanguage("de");
    expect(t("app.retrying")).toBe("Verbindung wird wiederhergestellt…");
    expect(t("project.lockedBadge")).toBe("Gesperrt");
    setLanguage("th");
    expect(t("app.retrying").length).toBeGreaterThan(0);
    expect(t("project.lockedBadge").length).toBeGreaterThan(0);

    const bidPage = readFileSync(new URL("../src/pages/BidPage.tsx", import.meta.url), "utf8");
    const projectsPage = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
    const useLiveSrc = readFileSync(new URL("../src/lib/useLive.ts", import.meta.url), "utf8");
    const controlRoom = readFileSync(new URL("../src/pages/HostControlRoom.tsx", import.meta.url), "utf8");
    const hostCard = readFileSync(new URL("../src/pages/HostEventCard.tsx", import.meta.url), "utf8");
    const hostProjects = readFileSync(new URL("../src/pages/HostProjects.tsx", import.meta.url), "utf8");

    expect(bidPage).toContain("apiIdempotent");
    expect(bidPage).toContain("ConnectionBanner");
    expect(projectsPage).toContain("apiIdempotent");
    expect(projectsPage).toContain("ConnectionBanner");
    expect(projectsPage).toContain("g-locked-badge");
    expect(projectsPage).toContain("project.lockedByHost");
    expect(useLiveSrc).toContain("visibilitychange");
    expect(useLiveSrc).toContain("es.onopen");
    expect(controlRoom).toContain("Cancel typo bid");
    expect(hostCard).toContain("/api/host/events/${code}/bids/");
    expect(hostProjects).toContain("locked: nextLocked");
    expect(hostProjects).toContain("Unlock");
  });
});
