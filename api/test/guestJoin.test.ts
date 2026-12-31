import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { bid, createOpenEvent, freshApp, hostCookie, joinGuestEmail, mailbox, pool } from "./helpers.js";

let app: FastifyInstance;
let cookie: string;
let code: string;
let itemId: string;

beforeEach(async () => {
  await app?.close();
  app = await freshApp();
  cookie = await hostCookie(app);
  const ev = await createOpenEvent(app, cookie, [{ title: "Watch", startingBid: 1000, minIncrement: 100 }]);
  code = ev.code;
  itemId = ev.items[0].id;
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

function join(payload: Record<string, unknown>, token?: string) {
  return app.inject({
    method: "POST",
    url: `/api/events/${code}/join`,
    headers: token ? { "x-guest-token": token } : {},
    payload,
  });
}

describe("guest join with mandatory first name, surname, and email (no confirmation email)", () => {
  it("joins immediately without confirmation email or 6-digit code, sets cookie, and allows nullable phone", async () => {
    const res = await join({
      firstName: "Anna",
      surname: "Müller",
      email: "Anna.Mueller@Example.ORG",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().guest).toMatchObject({
      firstName: "Anna",
      surname: "Müller",
      displayName: "Anna Müller",
      name: "Anna Müller",
      email: "anna.mueller@example.org",
      phone: null,
    });
    expect(res.json().guest.token).toHaveLength(24);
    expect(String(res.headers["set-cookie"])).toMatch(/fl_guest=/);
    expect(mailbox.sent).toHaveLength(0);

    // Re-joining with the same email on another device also succeeds immediately (NO 202 code gate, NO email).
    const second = await join({
      firstName: "Anna",
      surname: "Müller",
      email: "anna.mueller@example.org",
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().guest.id).toBe(res.json().guest.id);
    expect(mailbox.sent).toHaveLength(0);
  });

  it("rejects missing first name, surname, or invalid email", async () => {
    expect((await join({ firstName: "", surname: "Müller", email: "a@example.org" })).statusCode).toBe(400);
    expect((await join({ firstName: "Anna", surname: "", email: "a@example.org" })).statusCode).toBe(400);
    expect((await join({ firstName: "Anna", surname: "Müller", email: "" })).statusCode).toBe(400);
    expect((await join({ firstName: "Anna", surname: "Müller", email: "invalid-email" })).statusCode).toBe(400);
    expect(mailbox.sent).toHaveLength(0);
  });

  it("handles optional mobile number: empty/null allowed, valid normalized, invalid 400, duplicate on other guest 409", async () => {
    // Invalid non-empty phone -> 400 with field error
    const bad = await join({
      firstName: "Anna",
      surname: "Müller",
      email: "anna@example.org",
      phone: "123",
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().fields?.phone).toMatch(/valid phone/i);

    // Valid Thai local mobile number -> normalized and saved
    const withPhone = await join({
      firstName: "Anna",
      surname: "Müller",
      email: "anna@example.org",
      phone: "081 234 5678",
    });
    expect(withPhone.statusCode).toBe(200);
    expect(withPhone.json().guest.phone).toBe("+66812345678");

    // Same guest re-joining with same phone succeeds cleanly
    const sameAgain = await join({
      firstName: "Anna",
      surname: "Müller",
      email: "anna@example.org",
      phone: "081 234 5678",
    });
    expect(sameAgain.statusCode).toBe(200);
    expect(sameAgain.json().guest.id).toBe(withPhone.json().guest.id);
    expect(sameAgain.json().guest.phone).toBe("+66812345678");

    // Different guest with same mobile number -> clean 409 (no 500 unique-index crash)
    const dupNew = await join({
      firstName: "Ben",
      surname: "Weber",
      email: "ben@example.org",
      phone: "081 234 5678",
    });
    expect(dupNew.statusCode).toBe(409);

    // Different guest joining with empty/null phone succeeds cleanly
    const noPhone = await join({
      firstName: "Ben",
      surname: "Weber",
      email: "ben@example.org",
      phone: "",
    });
    expect(noPhone.statusCode).toBe(200);
    expect(noPhone.json().guest.phone).toBeNull();

    // Existing guest trying to switch to Anna's phone -> clean 409
    const dupUpdate = await join({
      firstName: "Ben",
      surname: "Weber",
      email: "ben@example.org",
      phone: "081 234 5678",
    });
    expect(dupUpdate.statusCode).toBe(409);
  });

  it("email-only guest can bid immediately and appears with FirstName Surname", async () => {
    const g = await joinGuestEmail(app, code, {
      firstName: "Max",
      surname: "Weber",
      email: "max@example.org",
    });
    expect(g.phone).toBeNull();
    expect((await bid(app, code, g.token, itemId, 1000)).statusCode).toBe(200);
    const live = (await app.inject({ method: "GET", url: `/api/events/${code}` })).json();
    expect(live.items[0].highBidder).toBe("Max Weber");
    expect(JSON.stringify(live)).not.toContain("max@example.org");
  });

  it("host can add email-only guests without a phone number", async () => {
    const add = await app.inject({
      method: "POST",
      url: `/api/host/events/${code}/guests`,
      headers: { cookie },
      payload: { firstName: "VIP", surname: "Guest", email: "vip@example.org" },
    });
    expect(add.statusCode).toBe(200);
    expect(add.json().guest).toMatchObject({
      firstName: "VIP",
      surname: "Guest",
      name: "VIP Guest",
      email: "vip@example.org",
      phone: null,
    });
    expect(add.body).not.toMatch(/"token"/);

    const list = (await app.inject({ method: "GET", url: `/api/host/events/${code}/guests`, headers: { cookie } })).json();
    expect(list.guests[0]).toMatchObject({ email: "vip@example.org", phone: null, joined: false });
  });

  it("guest can update their email address later", async () => {
    const g = await joinGuestEmail(app, code, {
      firstName: "Lisa",
      surname: "Keller",
      email: "lisa@example.org",
    });
    const res = await app.inject({
      method: "PUT",
      url: `/api/events/${code}/me/email`,
      headers: { "x-guest-token": g.token },
      payload: { email: "Lisa.New@Example.org" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().guest.email).toBe("lisa.new@example.org");
  });
});

describe("rate limits and CORS", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("limits join attempts per IP + email", async () => {
    process.env.RATE_LIMIT_JOIN_PER_MIN = "3";
    await app.close();
    app = await freshApp();
    cookie = await hostCookie(app);
    code = (await createOpenEvent(app, cookie, [{ title: "W", startingBid: 1, minIncrement: 1 }])).code;
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await join({ firstName: "A", surname: "B", email: "limit@example.org" })).statusCode);
    }
    expect(statuses.slice(0, 3).every((s) => s === 200)).toBe(true);
    expect(statuses[3]).toBe(429);
    // A different email from the same IP (venue Wi-Fi) is unaffected.
    expect((await join({ firstName: "C", surname: "D", email: "other@example.org" })).statusCode).toBe(200);
  });

  it("CORS allows only PUBLIC_URL / CORS_ORIGINS", async () => {
    const good = await app.inject({ method: "GET", url: "/api/health", headers: { origin: "http://localhost:8080" } });
    expect(good.headers["access-control-allow-origin"]).toBe("http://localhost:8080");
    const evil = await app.inject({ method: "GET", url: "/api/health", headers: { origin: "https://evil.example" } });
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
