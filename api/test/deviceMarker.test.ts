import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createOpenEvent, freshApp, hostCookie, mailbox, pool } from "./helpers.js";

let app: FastifyInstance;
let code: string;

beforeEach(async () => {
  await app?.close();
  app = await freshApp();
  const cookie = await hostCookie(app);
  code = (await createOpenEvent(app, cookie, [{ title: "Watch", startingBid: 1000, minIncrement: 100 }])).code;
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

/** Extracts `name=value` for one cookie from a response's set-cookie headers. */
function cookieFrom(res: { headers: Record<string, unknown> }, name: string): string | null {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  for (const c of list) {
    const m = String(c).match(new RegExp(`^${name}=([^;]*)`));
    if (m) return `${name}=${m[1]}`;
  }
  return null;
}

function join(
  payload: { firstName?: string; surname?: string; email?: string; phone?: string; name?: string },
  cookie?: string,
) {
  return app.inject({
    method: "POST",
    url: `/api/events/${code}/join`,
    headers: cookie ? { cookie } : {},
    payload,
  });
}

const ANNA = { firstName: "Anna", surname: "Weber", email: "anna@example.org", phone: "081-000-0001" };
const BEN = { firstName: "Ben", surname: "Keller", email: "ben@example.org" };

describe("device marker and seamless email re-join", () => {
  it("issues a long-lived httpOnly device cookie on join without sending any confirmation email", async () => {
    const res = await join(ANNA);
    expect(res.statusCode).toBe(200);
    expect(mailbox.sent).toHaveLength(0);
    const raw = String(res.headers["set-cookie"]);
    expect(raw).toMatch(/fl_device=[A-Za-z0-9_-]{32}/);
    expect(raw).toMatch(/fl_device=[^,]*HttpOnly/i);
    expect(raw).toMatch(/fl_device=[^,]*Max-Age=\d{7,}/i);
  });

  it("after 'Not you? Log out', the same device re-joins with the same email seamlessly without a code", async () => {
    const first = await join(ANNA);
    const device = cookieFrom(first, "fl_device")!;
    expect(device).toBeTruthy();
    const out = await app.inject({ method: "POST", url: `/api/events/${code}/logout`, headers: { cookie: device } });
    expect(out.statusCode).toBe(200);
    // Logout clears the guest session but keeps the device marker.
    expect(cookieFrom(out, "fl_device")).toBeNull();
    const again = await join(ANNA, device);
    expect(again.statusCode).toBe(200);
    expect(again.json().guest.id).toBe(first.json().guest.id);
    expect(cookieFrom(again, "fl_guest")).toBeTruthy();
    expect(mailbox.sent).toHaveLength(0);
  });

  it("a second device with the same email resumes the same guest session seamlessly (no 6-digit code gate)", async () => {
    const first = await join(ANNA);
    expect(first.statusCode).toBe(200);
    const second = await join(ANNA);
    expect(second.statusCode).toBe(200);
    expect(second.json().guest.id).toBe(first.json().guest.id);
    expect(second.json().guest.token).toBe(first.json().guest.token);
    expect(cookieFrom(second, "fl_device")).toBeTruthy();
    expect(cookieFrom(second, "fl_guest")).toBeTruthy();

    const unknownDevice = await join(ANNA, "fl_device=" + "x".repeat(32));
    expect(unknownDevice.statusCode).toBe(200);
    expect(unknownDevice.json().guest.id).toBe(first.json().guest.id);
    expect(mailbox.sent).toHaveLength(0);
  });

  it("rejects phone-only or incomplete joins without sending any email", async () => {
    expect((await join({ phone: "081-000-0001" })).statusCode).toBe(400);
    expect((await join({ firstName: "Anna", surname: "Weber" })).statusCode).toBe(400);
    expect((await join({ firstName: "Anna", email: "anna@example.org" })).statusCode).toBe(400);
    expect(mailbox.sent).toHaveLength(0);
  });

  it("joining with a different email on the same device creates a separate guest session", async () => {
    const anna = await join(ANNA);
    const device = cookieFrom(anna, "fl_device")!;
    const ben = await join(BEN, device);
    expect(ben.statusCode).toBe(200);
    expect(ben.json().guest.id).not.toBe(anna.json().guest.id);
    expect(ben.json().guest.email).toBe("ben@example.org");
    expect(mailbox.sent).toHaveLength(0);
  });

  it("an already signed-in session gets its device remembered via /me", async () => {
    const first = await join(ANNA);
    const token = first.json().guest.token as string;
    await pool.query("DELETE FROM guest_devices");
    const me = await app.inject({ method: "GET", url: `/api/events/${code}/me`, headers: { "x-guest-token": token } });
    expect(me.json().guest).toBeTruthy();
    const device = cookieFrom(me, "fl_device")!;
    expect(device).toBeTruthy();
    const { rows } = await pool.query("SELECT guest_id FROM guest_devices WHERE guest_id = $1", [first.json().guest.id]);
    expect(rows).toHaveLength(1);
    expect((await join(ANNA, device)).statusCode).toBe(200);
  });
});

describe("board name updates (inline on the bid page)", () => {
  it("guest joins with first name, surname, and email, then updates and resets their board name", async () => {
    const res = await join(BEN);
    expect(res.statusCode).toBe(200);
    const g = res.json().guest;
    expect(g).toMatchObject({
      firstName: "Ben",
      surname: "Keller",
      displayName: "Ben Keller",
      name: "Ben Keller",
      nameSet: true,
    });

    const put = await app.inject({
      method: "PUT",
      url: `/api/events/${code}/me/name`,
      headers: { "x-guest-token": g.token },
      payload: { name: "  Ben   K. " },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().guest).toMatchObject({ name: "Ben K.", displayName: "Ben K.", nameSet: true });
    const me = await app.inject({ method: "GET", url: `/api/events/${code}/me`, headers: { "x-guest-token": g.token } });
    expect(me.json().guest).toMatchObject({ name: "Ben K.", displayName: "Ben K.", nameSet: true });

    const reset = await app.inject({
      method: "PUT",
      url: `/api/events/${code}/me/name`,
      headers: { "x-guest-token": g.token },
      payload: { name: "" },
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.json().guest).toMatchObject({ name: "Ben Keller", displayName: "Ben Keller", nameSet: true });
  });

  it("needs a guest session", async () => {
    const res = await app.inject({ method: "PUT", url: `/api/events/${code}/me/name`, payload: { name: "X" } });
    expect(res.statusCode).toBe(401);
  });
});
