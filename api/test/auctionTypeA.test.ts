import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { bid, createOpenEvent, freshApp, hostCookie, joinGuestEmail, multipart, pool } from "./helpers.js";
import { BUY_NOW_DISABLED_ERROR } from "../src/auction.js";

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

describe("Typ A classic auction: buy-now disabled", () => {
  it("rejects POST /api/events/:code/items/:itemId/buy-now with 410", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Hotel Weekend", startingBid: 2000, minIncrement: 200 },
    ]);
    const res = await app.inject({
      method: "POST",
      url: `/api/events/${code}/items/${items[0].id}/buy-now`,
      payload: {},
    });
    expect(res.statusCode).toBe(410);
    expect(res.json().error).toBe(BUY_NOW_DISABLED_ERROR);
  });

  it("disallows setting buyNow on host event/item create and item update", async () => {
    const createEv = await app.inject({
      method: "POST",
      url: "/api/host/events",
      headers: { cookie },
      payload: {
        title: "Typ A Gala",
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 3_600_000).toISOString(),
        items: [{ title: "Lot", startingBid: 1000, minIncrement: 100, buyNow: 5000 }],
      },
    });
    expect(createEv.statusCode).toBe(400);
    expect(createEv.json().error).toBe(BUY_NOW_DISABLED_ERROR);

    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Spa Voucher", startingBid: 1000, minIncrement: 100 },
    ]);

    const mpAdd = multipart({
      title: "With Buy Now",
      startingBid: "1000",
      minIncrement: "100",
      buyNow: "5000",
    });
    const addRes = await app.inject({
      method: "POST",
      url: `/api/host/events/${code}/items`,
      headers: { cookie, "content-type": mpAdd.contentType },
      payload: mpAdd.payload,
    });
    expect(addRes.statusCode).toBe(400);
    expect(addRes.json().error).toBe(BUY_NOW_DISABLED_ERROR);

    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/host/events/${code}/items/${items[0].id}`,
      headers: { cookie },
      payload: { buyNow: 4000 },
    });
    expect(patchRes.statusCode).toBe(400);
    expect(patchRes.json().error).toBe(BUY_NOW_DISABLED_ERROR);
  });

  it("ignores legacy DB buy_now values so bidding continues purely as highest-bidder-wins", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Legacy Lot", startingBid: 500, minIncrement: 100 },
    ]);
    await pool.query("UPDATE items SET buy_now = 1000 WHERE id = $1", [items[0].id]);

    const a = await joinGuestEmail(app, code, { firstName: "Anna", surname: "Meyer", email: "anna@example.org" });
    const b = await joinGuestEmail(app, code, { firstName: "Ben", surname: "Weber", email: "ben@example.org" });

    const first = await bid(app, code, a.token, items[0].id, 1200);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ amount: 1200, buyNow: false });

    const second = await bid(app, code, b.token, items[0].id, 1500);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ amount: 1500, buyNow: false });

    const live = (await app.inject({ method: "GET", url: `/api/events/${code}` })).json();
    expect(live.items[0]).toMatchObject({ buyNow: null, soldViaBuyNow: false, highBid: 1500 });
  });
});

describe("Typ A classic auction: concurrent bids (Promise.all race condition)", () => {
  it("serializes concurrent bids so only strictly-increasing valid bids win with no lost updates", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Signed Jersey", startingBid: 1000, minIncrement: 100 },
    ]);
    const guests = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        joinGuestEmail(app, code, {
          firstName: `Bidder${i + 1}`,
          surname: "Test",
          email: `bidder${i + 1}@example.org`,
        }),
      ),
    );

    // Race 1: 8 concurrent guests all trying the exact same opening bid (1000). Exactly 1 wins.
    const sameResults = await Promise.all(guests.map((g) => bid(app, code, g.token, items[0].id, 1000)));
    expect(sameResults.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(sameResults.filter((r) => r.statusCode === 400)).toHaveLength(7);

    // Race 2: concurrent bids at distinct increasing amounts (1100..1800).
    // Every accepted bid must be strictly higher than the previous accepted bid, and final highBid must be 1800.
    const ladderAmounts = [1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800];
    const ladderResults = await Promise.all(
      guests.map((g, idx) => bid(app, code, g.token, items[0].id, ladderAmounts[idx])),
    );
    const accepted = ladderResults
      .filter((r) => r.statusCode === 200)
      .map((r) => r.json().amount as number)
      .sort((x, y) => x - y);
    expect(accepted.length).toBeGreaterThanOrEqual(1);
    expect(accepted[accepted.length - 1]).toBe(1800);
    // Strictly increasing (no duplicate amounts accepted).
    expect(new Set(accepted).size).toBe(accepted.length);

    const live = (await app.inject({ method: "GET", url: `/api/events/${code}` })).json();
    expect(live.items[0].highBid).toBe(1800);
    expect(live.items[0].bidCount).toBe(1 + accepted.length);
  });
});

describe("Typ A classic auction: atomic anti-sniping (+2 min extension)", () => {
  it("does not extend when bidding outside the final 120s, and extends +120s atomically inside the final 120s", async () => {
    const { code, eventId, items } = await createOpenEvent(app, cookie, [
      { title: "VIP Dinner", startingBid: 1000, minIncrement: 100 },
    ]);
    const a = await joinGuestEmail(app, code, { firstName: "Anna", surname: "Meyer", email: "anna@example.org" });
    const b = await joinGuestEmail(app, code, { firstName: "Ben", surname: "Weber", email: "ben@example.org" });

    // Well outside final 120s (~1 hour remaining): no extension.
    const early = await bid(app, code, a.token, items[0].id, 1000);
    expect(early.statusCode).toBe(200);
    expect(early.json().extended).toBe(false);

    // Move auction end to 60 seconds from now (inside final 120s).
    const beforeRes = await pool.query(
      "UPDATE events SET ends_at = now() + make_interval(secs => 60) WHERE id = $1 RETURNING ends_at",
      [eventId],
    );
    const endsBefore = new Date(beforeRes.rows[0].ends_at).getTime();

    // Invalid (too low) bid inside final 120s must NOT extend the auction.
    const low = await bid(app, code, b.token, items[0].id, 1050);
    expect(low.statusCode).toBe(400);
    const afterLow = await pool.query("SELECT ends_at FROM events WHERE id = $1", [eventId]);
    expect(new Date(afterLow.rows[0].ends_at).getTime()).toBe(endsBefore);

    // Valid bid inside final 120s atomically extends ends_at by +120 seconds.
    const snipe = await bid(app, code, b.token, items[0].id, 1100);
    expect(snipe.statusCode).toBe(200);
    const snipeBody = snipe.json();
    expect(snipeBody.extended).toBe(true);
    const endsAfter = new Date(snipeBody.endsAt as string).getTime();
    expect(endsAfter - endsBefore).toBeGreaterThanOrEqual(119_000);
    expect(endsAfter - endsBefore).toBeLessThanOrEqual(125_000);
    expect(snipeBody.live.event.endsAt).toBe(snipeBody.endsAt);

    // Immediate next bid now has ~180s remaining (>120s), so it should NOT extend again.
    const followUp = await bid(app, code, a.token, items[0].id, 1200);
    expect(followUp.statusCode).toBe(200);
    expect(followUp.json().extended).toBe(false);
    expect(new Date(followUp.json().endsAt as string).getTime()).toBe(endsAfter);
  });
});

describe("Typ A classic auction: per-item bidHistory with public pseudonym (no PII leak)", () => {
  it("returns recent bidHistory per item with display name/pseudonym and never leaks email or phone", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Art Print", startingBid: 1000, minIncrement: 100 },
    ]);
    const a = await joinGuestEmail(app, code, {
      firstName: "Anna",
      surname: "Secret",
      email: "anna.private@example.org",
      phone: "0812345678",
    });
    const b = await joinGuestEmail(app, code, {
      firstName: "Ben",
      surname: "Hidden",
      email: "ben.private@example.org",
      phone: "0898765432",
    });
    // Anna sets a public pseudonym on the board.
    await app.inject({
      method: "PUT",
      url: `/api/events/${code}/me/name`,
      headers: { "x-guest-token": a.token },
      payload: { name: "TigerFan99" },
    });

    expect((await bid(app, code, a.token, items[0].id, 1000)).statusCode).toBe(200);
    expect((await bid(app, code, b.token, items[0].id, 1200)).statusCode).toBe(200);

    const liveRes = await app.inject({ method: "GET", url: `/api/events/${code}` });
    expect(liveRes.statusCode).toBe(200);
    const bodyText = liveRes.body;
    expect(bodyText).not.toContain("anna.private@example.org");
    expect(bodyText).not.toContain("ben.private@example.org");
    expect(bodyText).not.toContain("0812345678");
    expect(bodyText).not.toContain("812345678");
    expect(bodyText).not.toContain("0898765432");

    const live = liveRes.json();
    const history = live.items[0].bidHistory as Array<{
      id: string;
      amount: number;
      bidderName: string;
      createdAt: string;
    }>;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ amount: 1200, bidderName: "Ben Hidden" });
    expect(history[1]).toMatchObject({ amount: 1000, bidderName: "TigerFan99" });
    expect(typeof history[0].id).toBe("string");
    expect(Number.isFinite(Date.parse(history[0].createdAt))).toBe(true);
  });
});

describe("Feature Cycle 4: Idempotency key replay & host typo bid cancellation (integration)", () => {
  it("replays a bid with the same Idempotency-Key without creating a duplicate row", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Weekend Villa", startingBid: 1000, minIncrement: 100 },
    ]);
    const a = await joinGuestEmail(app, code, { firstName: "Anna", surname: "Meyer", email: "anna@example.org" });

    const first = await app.inject({
      method: "POST",
      url: `/api/events/${code}/bids`,
      headers: { "x-guest-token": a.token, "idempotency-key": "wifi-retry-1" },
      payload: { itemId: items[0].id, amount: 1200 },
    });
    expect(first.statusCode).toBe(200);
    const firstBidId = first.json().bidId as string;

    const replay = await app.inject({
      method: "POST",
      url: `/api/events/${code}/bids`,
      headers: { "x-guest-token": a.token, "idempotency-key": "wifi-retry-1" },
      payload: { itemId: items[0].id, amount: 1200 },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({
      ok: true,
      idempotentReplay: true,
      bidId: firstBidId,
      amount: 1200,
    });

    const countRes = await pool.query("SELECT COUNT(*)::int AS c FROM bids WHERE item_id = $1", [items[0].id]);
    expect(countRes.rows[0].c).toBe(1);
  });

  it("allows host to cancel a typo bid and immediately restores the previous highest bid", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Fine Wine Set", startingBid: 1000, minIncrement: 100 },
    ]);
    const a = await joinGuestEmail(app, code, { firstName: "Anna", surname: "Meyer", email: "anna@example.org" });
    const b = await joinGuestEmail(app, code, { firstName: "Ben", surname: "Weber", email: "ben@example.org" });

    const validBid = await bid(app, code, a.token, items[0].id, 1500);
    expect(validBid.statusCode).toBe(200);
    const typoBid = await bid(app, code, b.token, items[0].id, 150000);
    expect(typoBid.statusCode).toBe(200);
    const typoBidId = typoBid.json().bidId as string;

    const cancelRes = await app.inject({
      method: "DELETE",
      url: `/api/host/events/${code}/bids/${typoBidId}`,
      headers: { cookie },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json()).toMatchObject({
      ok: true,
      cancelledBidId: typoBidId,
      restoredHighBid: 1500,
    });
    expect(cancelRes.json().live.items[0]).toMatchObject({
      highBid: 1500,
      highBidder: "Anna Meyer",
      bidCount: 1,
    });
  });
});
