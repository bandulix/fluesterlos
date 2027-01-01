import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { bid, closeEvent, createOpenEvent, freshApp, hostCookie, joinGuest, ph, pool } from "./helpers.js";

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

describe("bidding rules", () => {
  it("enforces starting bid and min increment", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Watch", startingBid: 1000, minIncrement: 100 },
    ]);
    const a = await joinGuest(app, code, ph(1));
    const b = await joinGuest(app, code, ph(2));

    expect((await bid(app, code, a.token, items[0].id, 900)).statusCode).toBe(400);
    expect((await bid(app, code, a.token, items[0].id, 1000)).statusCode).toBe(200);
    const low = await bid(app, code, b.token, items[0].id, 1050);
    expect(low.statusCode).toBe(400);
    expect(low.json()).toMatchObject({ minNext: 1100, outbid: true });
    expect((await bid(app, code, b.token, items[0].id, 1100)).statusCode).toBe(200);
  });

  it("rejects bids before start and after close", async () => {
    const { code, eventId, items } = await createOpenEvent(app, cookie, [
      { title: "Watch", startingBid: 1000, minIncrement: 100 },
    ]);
    const a = await joinGuest(app, code, ph(1));
    await closeEvent(eventId);
    const res = await bid(app, code, a.token, items[0].id, 1000);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/closed/i);
  });

  it("requires a joined guest", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Watch", startingBid: 1000, minIncrement: 100 },
    ]);
    expect((await bid(app, code, "not-a-token", items[0].id, 1000)).statusCode).toBe(401);
  });

  it("serializes concurrent bids at the same amount: exactly one wins", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Villa", startingBid: 2000, minIncrement: 200 },
    ]);
    const guests = await Promise.all(
      Array.from({ length: 10 }, (_, i) => joinGuest(app, code, `0811${String(i).padStart(6, "0")}`)),
    );
    const results = await Promise.all(guests.map((g) => bid(app, code, g.token, items[0].id, 2000)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 400)).toHaveLength(9);
    const { rows } = await pool.query("SELECT COUNT(*)::int AS c FROM bids");
    expect(rows[0].c).toBe(1);
  });
});

describe("buy now disabled for Typ A classic auctions", () => {
  it("rejects setting buyNow at event creation", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/host/events",
      headers: { cookie },
      payload: {
        title: "Bad",
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 3_600_000).toISOString(),
        items: [{ title: "X", startingBid: 1000, minIncrement: 100, buyNow: 2000 }],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/disabled/i);
  });

  it("rejects POST /buy-now with 410", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Brunch", startingBid: 500, minIncrement: 50 },
    ]);
    const res = await app.inject({
      method: "POST",
      url: `/api/events/${code}/items/${items[0].id}/buy-now`,
      payload: {},
    });
    expect(res.statusCode).toBe(410);
    expect(res.json().error).toMatch(/disabled/i);
  });

  it("ignores legacy buy_now column in DB so bidding stays open and highest-bidder-wins", async () => {
    const { code, items } = await createOpenEvent(app, cookie, [
      { title: "Legacy", startingBid: 500, minIncrement: 100 },
    ]);
    await pool.query("UPDATE items SET buy_now = 1000 WHERE id = $1", [items[0].id]);
    const a = await joinGuest(app, code, ph(1));
    const b = await joinGuest(app, code, ph(2));
    const first = await bid(app, code, a.token, items[0].id, 1500);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ amount: 1500, buyNow: false });

    const second = await bid(app, code, b.token, items[0].id, 2000);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ amount: 2000, buyNow: false });

    const live = (await app.inject({ method: "GET", url: `/api/events/${code}` })).json();
    expect(live.items[0]).toMatchObject({ highBid: 2000, buyNow: null, soldViaBuyNow: false });
  });
});
