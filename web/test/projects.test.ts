import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { setLanguage } from "../src/i18n";
import { bigScreenFrame } from "../src/lib/pledgeLogic";
import {
  crossedMilestone,
  isGewerkPledgeLocked,
  nextOpenTrade,
  pledgePresets,
  projectProgress,
  quickPledgeChips,
  resolveGewerkSupporters,
  tradeProgress,
} from "../src/lib/projectLogic";
import { t } from "../src/i18n";
import { seedText } from "../src/lib/projectCopy";
import { buildingStage } from "../src/lib/buildingStage";

describe("project progress", () => {
  it("caps a trade at its placeholder target and sums the building", () => {
    expect(tradeProgress(1000, 250)).toMatchObject({ remaining: 750, percent: 25, funded: false });
    expect(tradeProgress(1000, 1000).funded).toBe(true);
    expect(tradeProgress(1000, 1400)).toMatchObject({ remaining: 0, percent: 100, funded: true });
    expect(projectProgress([
      { target: 450000, raised: 450000 },
      { target: 180000, raised: 0 },
    ])).toMatchObject({ target: 630000, raised: 450000, remaining: 180000 });
  });
});

describe("demo school copy", () => {
  afterEach(() => setLanguage("en"));

  it("follows the guest language and leaves a host-typed name as entered", () => {
    setLanguage("en");
    expect(seedText("school", "title", "Schulgebäude")).toBe("School building");
    expect(seedText("roof", "description", "Roof structure and covering.")).toBe("Roof structure and covering.");
    setLanguage("de");
    expect(seedText("school", "title", "Schulgebäude")).toBe("Schulgebäude");
    expect(seedText("shell", "title", "Rohbau")).toBe("Rohbau");
    expect(seedText("furniture", "description", "x")).toContain("Tische");
    setLanguage("th");
    expect(seedText("school", "title", "Schulgebäude")).toBe("อาคารเรียน");
    expect(seedText("electrics", "title", "Elektro")).toBe("ระบบไฟฟ้า");
    expect(seedText(null, "title", "Custom hall")).toBe("Custom hall");
  });
});

describe("pledge path", () => {
  it("offers set amounts under the remainder and points at the trade closest to done", () => {
    expect(pledgePresets(250_000)).toEqual([1000, 5000, 10000, 25000]);
    expect(pledgePresets(8_000)).toEqual([1000, 5000]);
    expect(pledgePresets(500)).toEqual([]);
    const next = nextOpenTrade([
      { id: "shell", remaining: 800_000, percent: 0 },
      { id: "roof", remaining: 250_000, percent: 44.4 },
      { id: "furniture", remaining: 0, percent: 100 },
    ]);
    expect(next?.id).toBe("roof");
  });
});

describe("school building stages", () => {
  it("turns a trade from an outline into a finished part", () => {
    expect(buildingStage(0)).toBe("ghost");
    expect(buildingStage(18)).toBe("sketch");
    expect(buildingStage(44)).toBe("sketch");
    expect(buildingStage(60)).toBe("material");
    expect(buildingStage(100)).toBe("real");
  });
});

describe("projector project frame", () => {
  it("rotates project funding in with the auction", () => {
    expect(bigScreenFrame(0, 0, false, false, false, false, 1)).toBe("auction");
    expect(bigScreenFrame(1, 0, false, false, false, false, 1)).toBe("projects");
    expect(bigScreenFrame(3, 2, false, false, true, false, 1)).toBe("projects");
  });
});

describe("1-tap quick-pledge chips and milestone triggers", () => {
  it("returns currency-appropriate quick-pledge chips plus Complete Gewerk when remaining > 0", () => {
    expect(quickPledgeChips(50_000, "THB")).toEqual([
      { amount: 1_000, kind: "preset" },
      { amount: 2_500, kind: "preset" },
      { amount: 5_000, kind: "preset" },
      { amount: 10_000, kind: "preset" },
      { amount: 50_000, kind: "complete" },
    ]);
    expect(quickPledgeChips(4_000, "THB")).toEqual([
      { amount: 1_000, kind: "preset" },
      { amount: 2_500, kind: "preset" },
      { amount: 4_000, kind: "complete" },
    ]);
    expect(quickPledgeChips(800, "THB")).toEqual([
      { amount: 250, kind: "preset" },
      { amount: 500, kind: "preset" },
      { amount: 800, kind: "complete" },
    ]);
    expect(quickPledgeChips(100, "THB")).toEqual([
      { amount: 100, kind: "complete" },
    ]);
    expect(quickPledgeChips(0, "THB")).toEqual([]);
    expect(quickPledgeChips(400, "EUR")).toEqual([
      { amount: 25, kind: "preset" },
      { amount: 50, kind: "preset" },
      { amount: 100, kind: "preset" },
      { amount: 250, kind: "preset" },
      { amount: 400, kind: "complete" },
    ]);
    expect(quickPledgeChips(80, "USD")).toEqual([
      { amount: 25, kind: "preset" },
      { amount: 50, kind: "preset" },
      { amount: 80, kind: "complete" },
    ]);
  });

  it("detects 25% / 50% / 75% / 100% school building milestones cleanly", () => {
    expect(crossedMilestone(20, 25)).toBe(25);
    expect(crossedMilestone(49.9, 50.1)).toBe(50);
    expect(crossedMilestone(60, 78)).toBe(75);
    expect(crossedMilestone(90, 100)).toBe(100);
    // Jumping over multiple thresholds celebrates the highest milestone crossed
    expect(crossedMilestone(10, 80)).toBe(75);
    // Same bucket, decrease, or NaN does not trigger
    expect(crossedMilestone(25, 49.9)).toBeNull();
    expect(crossedMilestone(60, 55)).toBeNull();
    expect(crossedMilestone(Number.NaN, 50)).toBeNull();
  });

  it("wires persistent school progress, mission hook, clickable strip, and poster PDF link", () => {
    const engager = readFileSync(new URL("../src/pages/EngagerPage.tsx", import.meta.url), "utf8");
    const join = readFileSync(new URL("../src/pages/JoinPage.tsx", import.meta.url), "utf8");
    const bid = readFileSync(new URL("../src/pages/BidPage.tsx", import.meta.url), "utf8");
    const projects = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
    const hostCard = readFileSync(new URL("../src/pages/HostEventCard.tsx", import.meta.url), "utf8");

    expect(engager).toContain("SchoolMissionBar");
    expect(engager).toContain("screen.scanSchool");
    expect(engager).toContain("crossedMilestone");
    expect(join).toContain("join.missionHook");
    expect(join).toContain("g-join-school");
    expect(bid).toContain("g-school-strip");
    expect(bid).toContain("bid.schoolStripCta");
    expect(projects).toContain("quickPledgeChips");
    expect(projects).toContain("g-celebrate-banner");
    expect(hostCard).toContain("school-poster.pdf");
    expect(hostCard).toContain("School Building A4 Poster PDF");
  });
});

describe("Typ B Gewerk supporters list and funded lock state", () => {
  afterEach(() => setLanguage("en"));

  it("formats named supporters (with/without amount) and localizes anonymous supporters in EN/DE/TH", () => {
    const gewerk = {
      supporters: [
        { id: "s1", name: "Clara Berger", amount: 5_000, anonymous: false, createdAt: "2027-01-01T18:10:00Z" },
        { id: "s2", name: "Familie Weber", amount: null, anonymous: false, createdAt: "2027-01-01T18:05:00Z" },
        { id: "s3", name: "A guest", amount: null, anonymous: true, createdAt: "2027-01-01T18:00:00Z" },
      ],
    };

    setLanguage("en");
    expect(resolveGewerkSupporters(gewerk, t("project.supporterAnonymous"))).toEqual([
      { id: "s1", label: "Clara Berger", amount: 5_000, anonymous: false, createdAt: "2027-01-01T18:10:00Z" },
      { id: "s2", label: "Familie Weber", amount: null, anonymous: false, createdAt: "2027-01-01T18:05:00Z" },
      { id: "s3", label: "Anonymous supporter", amount: null, anonymous: true, createdAt: "2027-01-01T18:00:00Z" },
    ]);

    setLanguage("de");
    const deList = resolveGewerkSupporters(gewerk, t("project.supporterAnonymous"));
    expect(deList[2]).toMatchObject({ label: "Anonymer Unterstützer", amount: null, anonymous: true });

    setLanguage("th");
    const thList = resolveGewerkSupporters(gewerk, t("project.supporterAnonymous"));
    expect(thList[2]).toMatchObject({ label: "ผู้สนับสนุนไม่ประสงค์ออกนาม", amount: null, anonymous: true });
  });

  it("falls back cleanly to legacy donors + anonymousGifts payloads when supporters is omitted", () => {
    const legacy = {
      donors: [{ name: "Lena Berger", amount: 2_500 }],
      anonymousGifts: 2,
    };
    expect(resolveGewerkSupporters(legacy, "Anonymous supporter")).toEqual([
      { id: "donor-0", label: "Lena Berger", amount: 2_500, anonymous: false },
      { id: "anon-0", label: "Anonymous supporter", amount: null, anonymous: true },
      { id: "anon-1", label: "Anonymous supporter", amount: null, anonymous: true },
    ]);
  });

  it("locks pledge controls at 100% funded and wires supporters list + funded badge in ProjectsPage", () => {
    expect(isGewerkPledgeLocked({ funded: false, remaining: 1_000 })).toBe(false);
    expect(isGewerkPledgeLocked({ funded: true, remaining: 0 })).toBe(true);
    expect(isGewerkPledgeLocked({ funded: false, remaining: 0 })).toBe(true);

    setLanguage("de");
    expect(t("project.fullyFunded")).toBe("Voll finanziert");
    setLanguage("en");
    expect(t("project.fullyFunded")).toBe("Fully funded");

    const projects = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
    expect(projects).toContain("resolveGewerkSupporters");
    expect(projects).toContain("isGewerkPledgeLocked");
    expect(projects).toContain("g-gewerk-supporters");
    expect(projects).toContain("g-supporters-list");
    expect(projects).toContain("g-funded-badge");
    expect(projects).toContain("g-pledge-disabled");
    expect(projects).toContain("project.fullyFunded");
    expect(projects).toContain("project.pledgesClosed");
  });
});
