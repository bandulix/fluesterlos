import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createOpenEvent, freshApp, hostCookie, joinGuestEmail, pool } from "./helpers.js";

let app: FastifyInstance;
let cookie: string;

beforeEach(async () => {
  await app?.close();
  app = await freshApp();
  cookie = await hostCookie(app);
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

async function seedProjectWithGewerk(targetAmount: number) {
  const { code, eventId } = await createOpenEvent(app, cookie, [
    { title: "Gala Lot", startingBid: 1000, minIncrement: 100 },
  ]);
  const createdProj = await app.inject({
    method: "POST",
    url: `/api/host/events/${code}/projects`,
    headers: { cookie },
    payload: { title: "Schulgebäude", description: "Romklao Preschool", placeholder: false },
  });
  expect(createdProj.statusCode).toBe(200);
  const projectId = createdProj.json().live.projects[0].id as string;

  const createdGewerk = await app.inject({
    method: "POST",
    url: `/api/host/events/${code}/projects/${projectId}/gewerke`,
    headers: { cookie },
    payload: { title: "Dach", description: "Roof structure", targetAmount, placeholder: false },
  });
  expect(createdGewerk.statusCode).toBe(200);
  const gewerkId = createdGewerk.json().live.projects[0].gewerke[0].id as string;
  return { code, eventId, projectId, gewerkId };
}

describe("Typ B trade funding: hard cap concurrency & automatic lock at 100%", () => {
  it("prevents overfunding under concurrent Promise.all pledges near 100% and rejects excess with 400/409", async () => {
    const { code, gewerkId } = await seedProjectWithGewerk(10_000);
    const guests = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        joinGuestEmail(app, code, {
          firstName: `Supporter${i + 1}`,
          surname: "Gala",
          email: `supporter${i + 1}@example.org`,
        }),
      ),
    );

    // First bring the Gewerk to 80% funded (8,000 of 10,000 — 2,000 remaining).
    const base = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": guests[0].token },
      payload: { mode: "partial", amount: 8_000, namedPublicly: true, publicName: "Base Sponsor", showAmount: true },
    });
    expect(base.statusCode).toBe(200);
    expect(base.json().live.projects[0].gewerke[0]).toMatchObject({
      raised: 8_000,
      remaining: 2_000,
      funded: false,
    });

    // Race 5 concurrent pledges of 2,000 each against the 2,000 remaining:
    // Exactly 1 must succeed and hit 100%; the other 4 must be rejected with 409 (already funded) or 400.
    const results = await Promise.all(
      guests.slice(1).map((g, i) =>
        app.inject({
          method: "POST",
          url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
          headers: { "x-guest-token": g.token },
          payload: { mode: "partial", amount: 2_000, namedPublicly: true, publicName: `Racer ${i + 1}`, showAmount: true },
        }),
      ),
    );

    const accepted = results.filter((r) => r.statusCode === 200);
    const rejected = results.filter((r) => r.statusCode === 400 || r.statusCode === 409);
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    expect(rejected.every((r) => r.statusCode === 409)).toBe(true);

    // Verify DB sum and live payload never exceed target_amount (10,000).
    const sumRes = await pool.query(
      "SELECT COALESCE(SUM(amount), 0) AS raised FROM project_pledges WHERE gewerk_id = $1 AND payment_status <> 'void'",
      [gewerkId],
    );
    expect(Number(sumRes.rows[0].raised)).toBe(10_000);

    const live = (await app.inject({ method: "GET", url: `/api/events/${code}` })).json();
    expect(live.projects[0].gewerke[0]).toMatchObject({
      target: 10_000,
      raised: 10_000,
      remaining: 0,
      percent: 100,
      funded: true,
    });
  });

  it("serializes mixed concurrent partial pledges near cap so total raised never exceeds target_amount", async () => {
    const { code, gewerkId } = await seedProjectWithGewerk(5_000);
    const guests = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        joinGuestEmail(app, code, {
          firstName: `Mixed${i + 1}`,
          surname: "Donor",
          email: `mixed${i + 1}@example.org`,
        }),
      ),
    );

    // 5 concurrent pledges of 2,000 each against a 5,000 target:
    // At most 2 can succeed (4,000 raised, 1,000 remaining); the remaining 3 must fail with 400 (> remaining).
    const race = await Promise.all(
      guests.map((g) =>
        app.inject({
          method: "POST",
          url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
          headers: { "x-guest-token": g.token },
          payload: { mode: "partial", amount: 2_000 },
        }),
      ),
    );

    expect(race.filter((r) => r.statusCode === 200)).toHaveLength(2);
    expect(race.filter((r) => r.statusCode === 400)).toHaveLength(3);

    const live = (await app.inject({ method: "GET", url: `/api/events/${code}` })).json();
    expect(live.projects[0].gewerke[0]).toMatchObject({
      target: 5_000,
      raised: 4_000,
      remaining: 1_000,
      funded: false,
    });

    // Attempting 1,500 (> 1,000 remaining) is rejected with 400.
    const tooHigh = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": guests[0].token },
      payload: { mode: "partial", amount: 1_500 },
    });
    expect(tooHigh.statusCode).toBe(400);

    // Completing the exact 1,000 remaining locks the Gewerk at funded: true.
    const finish = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": guests[0].token },
      payload: { mode: "full" },
    });
    expect(finish.statusCode).toBe(200);
    expect(finish.json().pledge).toMatchObject({ amount: 1_000, kind: "full" });
    expect(finish.json().live.projects[0].gewerke[0]).toMatchObject({
      raised: 5_000,
      remaining: 0,
      percent: 100,
      funded: true,
    });

    // Subsequent partial and full pledges are rejected with 409.
    const afterPartial = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": guests[1].token },
      payload: { mode: "partial", amount: 100 },
    });
    expect(afterPartial.statusCode).toBe(409);

    const afterFull = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": guests[2].token },
      payload: { mode: "full" },
    });
    expect(afterFull.statusCode).toBe(409);
  });
});

describe("Typ B trade funding: per-Gewerk supporters list formatting (named vs anonymous)", () => {
  it("returns newest-first non-void supporters with optional amount and never leaks anonymous PII", async () => {
    const { code, gewerkId } = await seedProjectWithGewerk(20_000);
    const anna = await joinGuestEmail(app, code, {
      firstName: "Anna",
      surname: "Secret",
      email: "anna.secret@example.org",
      phone: "0812345678",
    });
    const ben = await joinGuestEmail(app, code, {
      firstName: "Ben",
      surname: "Weber",
      email: "ben.weber@example.org",
      phone: "0898765432",
    });
    const clara = await joinGuestEmail(app, code, {
      firstName: "Clara",
      surname: "Berger",
      email: "clara.berger@example.org",
    });

    // 1) Anonymous pledge
    const p1 = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": anna.token },
      payload: { mode: "partial", amount: 2_000, namedPublicly: false },
    });
    expect(p1.statusCode).toBe(200);

    // 2) Named pledge without amount
    const p2 = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": ben.token },
      payload: { mode: "partial", amount: 3_000, namedPublicly: true, publicName: "Familie Weber", showAmount: false },
    });
    expect(p2.statusCode).toBe(200);

    // 3) Named pledge with amount
    const p3 = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": clara.token },
      payload: { mode: "partial", amount: 5_000, namedPublicly: true, publicName: "Clara Berger", showAmount: true },
    });
    expect(p3.statusCode).toBe(200);

    const liveRes = await app.inject({ method: "GET", url: `/api/events/${code}` });
    expect(liveRes.statusCode).toBe(200);
    const bodyText = liveRes.body;
    expect(bodyText).not.toContain("Anna");
    expect(bodyText).not.toContain("Secret");
    expect(bodyText).not.toContain("anna.secret@example.org");
    expect(bodyText).not.toContain("ben.weber@example.org");
    expect(bodyText).not.toContain("0812345678");
    expect(bodyText).not.toContain("812345678");
    expect(bodyText).not.toContain("0898765432");

    const gewerk = liveRes.json().projects[0].gewerke[0];
    expect(gewerk.supporters).toHaveLength(3);
    // Ordered newest first: Clara -> Familie Weber -> Anonymous
    expect(gewerk.supporters[0]).toMatchObject({
      id: p3.json().pledge.id,
      name: "Clara Berger",
      amount: 5_000,
      anonymous: false,
    });
    expect(gewerk.supporters[1]).toMatchObject({
      id: p2.json().pledge.id,
      name: "Familie Weber",
      amount: null,
      anonymous: false,
    });
    expect(gewerk.supporters[2]).toMatchObject({
      id: p1.json().pledge.id,
      name: "A guest",
      amount: null,
      anonymous: true,
    });
    expect(Number.isFinite(Date.parse(gewerk.supporters[0].createdAt))).toBe(true);
  });
});

describe("Feature Cycle 4: Gewerk idempotency replay & manual host lock/unlock (integration)", () => {
  it("replays Gewerk pledge with same Idempotency-Key without double-pledging (even after reaching 100%)", async () => {
    const { code, gewerkId } = await seedProjectWithGewerk(5_000);
    const anna = await joinGuestEmail(app, code, {
      firstName: "Anna",
      surname: "Meyer",
      email: "anna.idem@example.org",
    });

    const first = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": anna.token, "idempotency-key": "gewerk-retry-1" },
      payload: { mode: "full" },
    });
    expect(first.statusCode).toBe(200);
    const pledgeId = first.json().pledge.id as string;

    // Retrying after reaching 100% funded with the same key returns 200 idempotentReplay instead of 409!
    const replay = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": anna.token, "idempotency-key": "gewerk-retry-1" },
      payload: { mode: "full" },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({
      ok: true,
      idempotentReplay: true,
      pledge: { id: pledgeId, amount: 5_000 },
    });

    const countRes = await pool.query("SELECT COUNT(*)::int AS c FROM project_pledges WHERE gewerk_id = $1", [gewerkId]);
    expect(countRes.rows[0].c).toBe(1);
  });

  it("blocks pledges with 409 when host locks a Gewerk and allows pledges again when unlocked", async () => {
    const { code, gewerkId } = await seedProjectWithGewerk(10_000);
    const ben = await joinGuestEmail(app, code, {
      firstName: "Ben",
      surname: "Weber",
      email: "ben.lock@example.org",
    });

    const lockRes = await app.inject({
      method: "PATCH",
      url: `/api/host/events/${code}/gewerke/${gewerkId}`,
      headers: { cookie },
      payload: { locked: true },
    });
    expect(lockRes.statusCode).toBe(200);
    expect(lockRes.json().live.projects[0].gewerke[0].locked).toBe(true);

    const blocked = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": ben.token },
      payload: { mode: "partial", amount: 2_000 },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error).toBe("This trade is locked by the host");

    const unlockRes = await app.inject({
      method: "PATCH",
      url: `/api/host/events/${code}/gewerke/${gewerkId}`,
      headers: { cookie },
      payload: { locked: false },
    });
    expect(unlockRes.statusCode).toBe(200);
    expect(unlockRes.json().live.projects[0].gewerke[0].locked).toBe(false);

    const ok = await app.inject({
      method: "POST",
      url: `/api/events/${code}/gewerke/${gewerkId}/pledges`,
      headers: { "x-guest-token": ben.token },
      payload: { mode: "partial", amount: 2_000 },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().pledge.amount).toBe(2_000);
  });
});
