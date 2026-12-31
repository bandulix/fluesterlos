import type { FastifyInstance } from "fastify";
import { pool, migrate } from "../src/db.js";
import { buildApp } from "../src/app.js";
import { mailbox } from "./mailbox.js";

let migrated = false;

export async function freshApp(): Promise<FastifyInstance> {
  if (!migrated) {
    await migrate();
    migrated = true;
  }
  await pool.query(`
    TRUNCATE recognition_audit, donation_route_audit, donation_route_overrides, pledge_audit, pledges, invoice_donations,
      invoice_gewerke, project_pledges, gewerke, projects, admin_invites,
      guest_login_codes, invoice_lines, invoices,
      bids, guests, needs, items, events, sponsors, host_sessions, host_users RESTART IDENTITY CASCADE;
    UPDATE host_settings SET
      promptpay_id = NULL, payee_name = NULL, qr_image_path = NULL,
      donation_threshold = 10000,
      mercy_display_name = '', mercy_instructions = '', mercy_bank_details = '',
      mercy_payment_link = '', mercy_qr_path = NULL, mercy_receipt_note = '',
      wolfgang_display_name = '', wolfgang_qr_path = NULL, wolfgang_promptpay_id = NULL;
  `);
  mailbox.reset();
  const app = await buildApp({ logger: false });
  await app.ready();
  return app;
}

function cookieHeader(setCookie: string | string[] | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return list.map((c) => c.split(";")[0]).join("; ");
}

export async function hostCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/host/auth/register",
    payload: { email: "host@example.org", password: "password123", bootstrapToken: "test-bootstrap-token" },
  });
  if (res.statusCode !== 200) throw new Error(`register failed: ${res.body}`);
  return cookieHeader(res.headers["set-cookie"]);
}

export type TestItem = {
  title: string;
  startingBid: number;
  minIncrement: number;
  buyNow?: number | null;
  kind?: "voucher" | "physical";
  sponsorName?: string;
};

/** Creates an open auction (started a minute ago, ends in an hour). */
export async function createOpenEvent(app: FastifyInstance, cookie: string, items: TestItem[]) {
  const res = await app.inject({
    method: "POST",
    url: "/api/host/events",
    headers: { cookie },
    payload: {
      title: "Test Gala",
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      currency: "THB",
      items,
    },
  });
  if (res.statusCode !== 200) throw new Error(`create event failed: ${res.body}`);
  const live = res.json() as { event: { code: string; id: string }; items: Array<{ id: string; title: string }> };
  return { code: live.event.code, eventId: live.event.id, items: live.items };
}

export async function closeEvent(eventId: string) {
  await pool.query(
    "UPDATE events SET starts_at = now() - interval '2 hours', ends_at = now() - interval '1 second' WHERE id = $1",
    [eventId],
  );
}

/** Valid Thai mobile number for test guest n (local format, e.g. 0810000007). */
export function ph(n: number): string {
  return `081${String(n).padStart(7, "0")}`;
}

/** E.164 form of ph(n). */
export function e164(n: number): string {
  return `+6681${String(n).padStart(7, "0")}`;
}

export async function joinGuest(app: FastifyInstance, code: string, phone: string, name = "", email?: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const firstName = parts[0] || "Guest";
  const surname = parts.slice(1).join(" ") || phone.replace(/\D/g, "").slice(-4) || "Member";
  const derivedEmail = email || `guest-${phone.replace(/\D/g, "") || Math.random().toString(36).slice(2)}@example.org`;
  const res = await app.inject({
    method: "POST",
    url: `/api/events/${code}/join`,
    payload: {
      firstName,
      surname,
      email: derivedEmail,
      ...(phone ? { phone } : {}),
      ...(name ? { name } : {}),
    },
  });
  if (res.statusCode !== 200) throw new Error(`join failed: ${res.statusCode} ${res.body}`);
  return (res.json() as {
    guest: {
      id: string;
      token: string;
      name: string;
      firstName: string | null;
      surname: string | null;
      displayName: string;
      phone: string | null;
      email: string | null;
    };
  }).guest;
}

export async function joinGuestEmail(
  app: FastifyInstance,
  code: string,
  opts: { firstName: string; surname: string; email: string; phone?: string },
) {
  const res = await app.inject({
    method: "POST",
    url: `/api/events/${code}/join`,
    payload: opts,
  });
  if (res.statusCode !== 200) throw new Error(`join failed: ${res.statusCode} ${res.body}`);
  return (res.json() as {
    guest: {
      id: string;
      token: string;
      name: string;
      firstName: string;
      surname: string;
      displayName: string;
      phone: string | null;
      email: string;
    };
  }).guest;
}

export function bid(app: FastifyInstance, code: string, token: string, itemId: string, amount: number) {
  return app.inject({
    method: "POST",
    url: `/api/events/${code}/bids`,
    headers: { "x-guest-token": token },
    payload: { itemId, amount },
  });
}

export { pool, mailbox };

/** Builds a multipart/form-data body for app.inject. */
export function multipart(
  fields: Record<string, string>,
  files: Array<{ field: string; filename: string; type: string; content: Buffer | string }> = [],
) {
  const boundary = "----fltest" + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  for (const f of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\n` +
          `Content-Type: ${f.type}\r\n\r\n`,
      ),
    );
    chunks.push(Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

export const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
