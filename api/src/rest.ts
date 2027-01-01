import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "./db.js";
import {
  ANTI_SNIPING_EXTENSION_SECONDS,
  BUY_NOW_DISABLED_ERROR,
  auctionStatus,
  money,
  publicBidderName,
  shouldTriggerAntiSniping,
} from "./auction.js";
import { publish, subscribe } from "./sse.js";
import { contentTypeFor, readDataFile, saveUpload } from "./storage.js";
import {
  guestFromRequest,
  joinGuest,
  leaderKey,
  pendingLoginRequests,
  setGuestEmail,
  setGuestName,
  setGuestReceiptName,
  hasChosenName,
  tokenFromRequest,
  upsertGuest,
  validateGuestJoinInput,
  verifyGuestCode,
} from "./guestAuth.js";
import { upsertSponsor } from "./sponsors.js";
import { ensureDeviceId, rememberDevice } from "./devices.js";
import { isAllowedOrigin, rateLimitFor } from "./security.js";
import { cookieSecure } from "./hostAuth.js";
import { listGuestPledges } from "./needs.js";
import { myProjectPledges } from "./projects.js";
import { applyProxyBids, soCloseOffer } from "./proxyBid.js";

/** Seconds the guest app offers "Undo" after a bid. */
export const BID_UNDO_SECONDS = 5;
/** A purchase (buy-now / fixed price) is a bigger step: a little longer to take it back. */
export const BUY_NOW_UNDO_SECONDS = 8;
/** Server-side grace (covers network latency on top of the visible undo window). */
const BID_UNDO_GRACE_SECONDS = 15;

type EventRow = { id: string; code: string; title: string; starts_at: Date; ends_at: Date; currency?: string };
type LiveBuilder = (eventId: string, code: string) => Promise<unknown>;

const PUBLIC_URL = () => process.env.PUBLIC_URL ?? "http://localhost:8080";

async function readParts(req: import("fastify").FastifyRequest) {
  const fields: Record<string, string> = {};
  const files: Array<{ fieldname: string; filename: string; mimetype: string; buffer: Buffer }> = [];
  for await (const part of req.parts()) {
    if (part.type === "file") {
      files.push({
        fieldname: part.fieldname,
        filename: part.filename,
        mimetype: part.mimetype,
        buffer: await part.toBuffer(),
      });
    } else {
      fields[part.fieldname] = String(part.value ?? "");
    }
  }
  return { fields, files };
}

const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function isImageUpload(file: { filename: string; mimetype: string }) {
  const mime = (file.mimetype || "").toLowerCase();
  if (IMAGE_MIME.has(mime)) return true;
  return /\.(jpe?g|png|webp|gif)$/i.test(file.filename || "");
}

function guestDto(g: {
  id: string;
  name: string;
  first_name?: string | null;
  surname?: string | null;
  display_name?: string | null;
  email: string | null;
  phone: string | null;
  token: string;
  guest_no?: number | null;
  receipt_name?: string | null;
  recognize_public?: boolean;
  public_name?: string;
  show_pledge_amount?: boolean;
  recognition_hidden?: boolean;
  recognition_name?: string;
}) {
  const moderated = (g.recognition_name ?? "").trim();
  return {
    id: g.id,
    name: g.name,
    firstName: g.first_name ?? null,
    surname: g.surname ?? null,
    displayName: g.display_name ?? g.name,
    nameSet: hasChosenName(g),
    guestNo: g.guest_no ?? null,
    email: g.email,
    phone: g.phone ?? null,
    token: g.token,
    receiptName: g.receipt_name ?? null,
    recognition: {
      namedPublicly: Boolean(g.recognize_public),
      publicName: moderated || (g.public_name ?? ""),
      showAmount: Boolean(g.show_pledge_amount),
      hiddenByHost: Boolean(g.recognition_hidden),
    },
  };
}

export function registerRestRoutes(
  app: FastifyInstance,
  deps: {
    codeOf: (raw: string) => string;
    getEventByCode: (code: string) => Promise<EventRow | undefined>;
    buildLivePayload: LiveBuilder;
    requireHost: (req: import("fastify").FastifyRequest) => Promise<unknown>;
  },
) {
  const { codeOf, getEventByCode, buildLivePayload, requireHost } = deps;

  /**
   * Multipart add-item. Fields: title, startingBid, minIncrement, optional description, buyNow,
   * kind ("voucher" | "physical", default voucher), sponsorName or sponsorId, retailValue, notes (host-only).
   * Files: voucherPdf (optional — can be attached later), photo, sponsorLogo.
   */
  app.post("/api/host/events/:code/items", async (req, reply) => {
    try {
      await requireHost(req);
    } catch {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    if (!req.isMultipart?.()) {
      return reply.code(400).send({
        error: "multipart required: title, startingBid, minIncrement (+ optional voucherPdf, photo, sponsorLogo)",
      });
    }
    const { fields, files } = await readParts(req);
    const title = (fields.title || "").trim();
    const description = fields.description || "";
    const startingBid = Number(fields.startingBid);
    const minIncrement = Number(fields.minIncrement);
    const buyNowRaw = fields.buyNow?.trim() ?? "";
    const kind = (fields.kind || "voucher").trim().toLowerCase();
    const retailValue = fields.retailValue?.trim() ? Number(fields.retailValue) : null;
    const notes = (fields.notes || "").slice(0, 2000);
    const pdf = files.find(
      (f) =>
        f.fieldname === "voucherPdf" ||
        (f.fieldname !== "photo" && f.fieldname !== "sponsorLogo" &&
          (f.mimetype === "application/pdf" || f.filename.toLowerCase().endsWith(".pdf"))),
    );
    const logo = files.find((f) => f.fieldname === "sponsorLogo");
    const photo = files.find(
      (f) => f !== pdf && f !== logo && (f.fieldname === "photo" || isImageUpload(f)),
    );
    if (!title || !(startingBid > 0) || !(minIncrement > 0)) {
      return reply.code(400).send({ error: "title, startingBid, and minIncrement are required" });
    }
    if (kind !== "voucher" && kind !== "physical") {
      return reply.code(400).send({ error: "kind must be voucher or physical" });
    }
    if (buyNowRaw !== "") {
      return reply.code(400).send({ error: BUY_NOW_DISABLED_ERROR });
    }
    if (retailValue != null && !(retailValue >= 0)) {
      return reply.code(400).send({ error: "retailValue must be a positive number" });
    }
    if (photo && !isImageUpload(photo)) {
      return reply.code(400).send({ error: "photo must be jpg, png, webp, or gif" });
    }
    if (pdf && kind === "physical") {
      return reply.code(400).send({ error: "physical items have no voucher PDF" });
    }

    let sponsorId: string | null = null;
    if (fields.sponsorId?.trim()) {
      const s = await pool.query("SELECT id FROM sponsors WHERE id::text = $1", [fields.sponsorId.trim()]);
      if (!s.rows[0]) return reply.code(400).send({ error: "Unknown sponsor" });
      sponsorId = s.rows[0].id;
    } else if (fields.sponsorName?.trim()) {
      sponsorId = (await upsertSponsor(fields.sponsorName, logo ?? null)).id;
    } else if (logo) {
      return reply.code(400).send({ error: "sponsorLogo needs a sponsorName" });
    }

    const sortRes = await pool.query(
      "SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM items WHERE event_id = $1",
      [event.id],
    );
    const ins = await pool.query(
      `INSERT INTO items
        (event_id, title, description, photo_url, starting_bid, min_increment, buy_now, sort_order, kind, sponsor_id, retail_value, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [event.id, title, description, null, startingBid, minIncrement, null, sortRes.rows[0].n, kind, sponsorId, retailValue, notes],
    );
    const itemId = ins.rows[0].id as string;
    const voucherPath = pdf ? await saveUpload("vouchers", pdf.filename, pdf.buffer, itemId) : null;
    let photoPath: string | null = null;
    if (photo) {
      photoPath = await saveUpload("photos", photo.filename, photo.buffer, itemId);
    }
    await pool.query(
      "UPDATE items SET voucher_pdf_path = $1, photo_url = $2 WHERE id = $3",
      [voucherPath, photoPath, itemId],
    );
    const live = await buildLivePayload(event.id, event.code);
    publish(event.code, "update", live);
    return live;
  });

  app.get("/api/events/:code/items/:itemId/photo", async (req, reply) => {
    const { code, itemId } = req.params as { code: string; itemId: string };
    const event = await getEventByCode(codeOf(code));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const itemRes = await pool.query(
      "SELECT photo_url FROM items WHERE id = $1 AND event_id = $2",
      [itemId, event.id],
    );
    const stored = itemRes.rows[0]?.photo_url as string | null | undefined;
    if (!stored) return reply.code(404).send({ error: "No photo" });
    if (/^https?:\/\//i.test(stored)) {
      return reply.redirect(stored);
    }
    const buf = await readDataFile(stored);
    return reply
      .header("Cache-Control", "public, max-age=86400")
      .type(contentTypeFor(stored))
      .send(buf);
  });

  app.get("/api/events/:code", async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    return buildLivePayload(event.id, event.code);
  });

  app.get("/api/host/events/:code/guests", async (req, reply) => {
    try {
      await requireHost(req);
    } catch {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const { rows } = await pool.query(
      `SELECT g.id, g.name, g.first_name, g.surname, g.display_name, g.email, g.phone, g.created_at, g.claimed_at,
        (SELECT COUNT(*)::int FROM bids b WHERE b.guest_id = g.id) AS bid_count
       FROM guests g
       WHERE g.event_id = $1
       ORDER BY lower(g.email) NULLS LAST, g.phone NULLS LAST, g.created_at`,
      [event.id],
    );
    return {
      guests: rows.map((g) => ({
        id: g.id,
        name: g.name,
        firstName: g.first_name ?? null,
        surname: g.surname ?? null,
        displayName: g.display_name ?? g.name,
        email: g.email ?? null,
        phone: g.phone ?? null,
        joined: Boolean(g.claimed_at),
        bidCount: g.bid_count,
        createdAt: new Date(g.created_at).toISOString(),
      })),
    };
  });

  const addGuestSchema = z.object({
    firstName: z.string().max(80).optional().default(""),
    surname: z.string().max(80).optional().default(""),
    name: z.string().max(120).optional().default(""),
    email: z.string().email().max(200).optional().or(z.literal("")),
    phone: z.string().max(40).optional().nullable().or(z.literal("")),
  });

  app.post("/api/host/events/:code/guests", async (req, reply) => {
    try {
      await requireHost(req);
    } catch {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const parsed = addGuestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const guest = await upsertGuest({
      eventId: event.id,
      firstName: parsed.data.firstName || null,
      surname: parsed.data.surname || null,
      name: parsed.data.name || null,
      email: parsed.data.email || null,
      phone: parsed.data.phone || null,
    });
    const live = await buildLivePayload(event.id, event.code);
    publish(event.code, "update", live);
    return {
      guest: {
        id: guest.id,
        name: guest.name,
        firstName: guest.first_name ?? null,
        surname: guest.surname ?? null,
        displayName: guest.display_name ?? guest.name,
        phone: guest.phone ?? null,
        email: guest.email ?? null,
      },
      live,
    };
  });

  /** Help desk: pending new-device codes. The host checks the person, then reads the code out. */
  app.get("/api/host/events/:code/login-requests", async (req, reply) => {
    try {
      await requireHost(req);
    } catch {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const event = await getEventByCode(codeOf((req.params as { code: string }).code));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    return { requests: await pendingLoginRequests(event.id) };
  });

  function setGuestCookie(reply: import("fastify").FastifyReply, token: string) {
    reply.setCookie("fl_guest", token, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: cookieSecure(PUBLIC_URL()),
      maxAge: 60 * 60 * 24 * 14,
    });
  }

  app.post("/api/events/:code/join", { config: rateLimitFor("join") }, async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const body = (req.body ?? {}) as {
      firstName?: unknown;
      surname?: unknown;
      email?: unknown;
      phone?: string | null;
      name?: unknown;
    };
    const checked = validateGuestJoinInput({
      firstName: body.firstName,
      surname: body.surname,
      email: body.email,
      phone: body.phone,
      name: body.name,
    });
    if (!checked.ok) {
      return reply.code(400).send({ error: checked.error, fields: checked.fields });
    }
    const deviceId = ensureDeviceId(req, reply);
    let result;
    try {
      result = await joinGuest({
        eventId: event.id,
        firstName: checked.firstName,
        surname: checked.surname,
        email: checked.email,
        phone: checked.phone,
        name: typeof body.name === "string" ? body.name : undefined,
        presentedToken: tokenFromRequest(req as never),
      });
    } catch (err) {
      const e = err as Error & { statusCode?: number; fields?: Record<string, string> };
      if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
        return reply.code(e.statusCode).send({
          error: e.message,
          ...(e.fields ? { fields: e.fields } : {}),
        });
      }
      throw err;
    }
    const guest = result.guest;
    await rememberDevice(guest.id, deviceId);
    setGuestCookie(reply, guest.token);
    const live = await buildLivePayload(event.id, event.code);
    publish(event.code, "update", live);
    return {
      guest: guestDto(guest),
      live,
    };
  });

  const verifySchema = z.object({
    phone: z.string().min(3).max(40),
    code: z.string().regex(/^\s*\d{6}\s*$/, "6-digit code required"),
    name: z.string().max(120).optional().default(""),
  });

  app.post("/api/events/:code/join/verify", { config: rateLimitFor("verify") }, async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const parsed = verifySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const guest = await verifyGuestCode({
      eventId: event.id,
      phone: parsed.data.phone,
      code: parsed.data.code,
      name: parsed.data.name,
    });
    await rememberDevice(guest.id, ensureDeviceId(req, reply));
    setGuestCookie(reply, guest.token);
    const live = await buildLivePayload(event.id, event.code);
    publish(event.code, "update", live);
    return {
      guest: guestDto(guest),
      live,
    };
  });

  app.get("/api/events/:code/me", async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return { guest: null };
    // Guests already signed in (e.g. before device markers existed) get this device remembered too.
    await rememberDevice(guest.id, ensureDeviceId(req, reply));
    const bidItems = await pool.query(
      `SELECT DISTINCT b.item_id FROM bids b JOIN items i ON i.id = b.item_id
       WHERE b.guest_id = $1 AND i.event_id = $2`,
      [guest.id, event.id],
    );
    const watches = await pool.query(
      `SELECT w.item_id FROM lot_watches w JOIN items i ON i.id = w.item_id
       WHERE w.guest_id = $1 AND i.event_id = $2`,
      [guest.id, event.id],
    );
    const maxes = await pool.query(
      `SELECT m.item_id, m.max_amount FROM max_bids m JOIN items i ON i.id = m.item_id
       WHERE m.guest_id = $1 AND m.cancelled_at IS NULL AND i.event_id = $2`,
      [guest.id, event.id],
    );
    return {
      guest: guestDto(guest),
      leaderKey: leaderKey(event.id, guest.id),
      bidItemIds: bidItems.rows.map((r) => r.item_id as string),
      watchedItemIds: watches.rows.map((r) => r.item_id as string),
      maxBids: maxes.rows.map((r) => ({ itemId: r.item_id as string, amount: money(r.max_amount) })),
      pledges: await listGuestPledges(guest.id, event.id),
      projectPledges: await myProjectPledges(event.id, guest.id),
    };
  });

  /** "Not you?" — forget this device's guest session (the guest can join again with their phone). */
  app.post("/api/events/:code/logout", async (_req, reply) => {
    reply.clearCookie("fl_guest", { path: "/" });
    return { ok: true };
  });

  const nameSchema = z.object({ name: z.string().max(120) });

  /** Guest sets their board name later (optional, inline on the bid page). */
  app.put("/api/events/:code/me/name", async (req, reply) => {
    const event = await getEventByCode(codeOf((req.params as { code: string }).code));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    const parsed = nameSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Name is too long" });
    const updated = await setGuestName(guest.id, parsed.data.name);
    // The board shows the new name right away.
    publish(event.code, "update", await buildLivePayload(event.id, event.code));
    return { guest: guestDto(updated) };
  });

  const receiptNameSchema = z.object({ name: z.string().max(200) });

  /** Donor name or company for a charity donation receipt. */
  app.put("/api/events/:code/me/receipt-name", async (req, reply) => {
    const event = await getEventByCode(codeOf((req.params as { code: string }).code));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    const parsed = receiptNameSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "That name is too long" });
    return { guest: guestDto(await setGuestReceiptName(guest.id, parsed.data.name)) };
  });

  const emailSchema = z.object({ email: z.string().email().max(200) });

  /** Guest adds/changes their own email (needed to receive voucher PDFs). */
  app.put("/api/events/:code/me/email", async (req, reply) => {
    const event = await getEventByCode(codeOf((req.params as { code: string }).code));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    const parsed = emailSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Please enter a valid email" });
    return { guest: guestDto(await setGuestEmail(guest.id, parsed.data.email)) };
  });

  /**
   * Accidental-bid protection: the bidder can take back their own bid for a few seconds,
   * but only while it is still the top bid on its item and the auction is open — so an
   * undo can never resurrect a lower bid over someone else's newer one.
   */
  app.delete("/api/events/:code/bids/:bidId", { config: rateLimitFor("bid") }, async (req, reply) => {
    const { code: rawCode, bidId } = req.params as { code: string; bidId: string };
    if (!z.string().uuid().safeParse(bidId).success) return reply.code(404).send({ error: "Bid not found" });
    const event = await getEventByCode(codeOf(rawCode));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const evNow = await client.query("SELECT starts_at, ends_at FROM events WHERE id = $1 FOR SHARE", [event.id]);
      if (auctionStatus(evNow.rows[0].starts_at, evNow.rows[0].ends_at) !== "open") {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "Auction is closed", tooLate: true });
      }
      const bidRes = await client.query(
        `SELECT b.id, b.item_id, b.guest_id, b.created_at, b.source FROM bids b JOIN items i ON i.id = b.item_id
          WHERE b.id = $1 AND i.event_id = $2`,
        [bidId, event.id],
      );
      const b = bidRes.rows[0];
      if (!b || b.guest_id !== guest.id) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "Bid not found" });
      }
      if (b.source === "proxy") {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "This bid can no longer be undone", tooLate: true });
      }
      await client.query("SELECT id FROM items WHERE id = $1 FOR UPDATE", [b.item_id]);
      const top = await client.query(
        "SELECT id FROM bids WHERE item_id = $1 ORDER BY amount DESC, created_at DESC LIMIT 1",
        [b.item_id],
      );
      const ageMs = Date.now() - new Date(b.created_at).getTime();
      if (top.rows[0]?.id !== b.id || ageMs > BID_UNDO_GRACE_SECONDS * 1000) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "This bid can no longer be undone", tooLate: true });
      }
      await client.query("DELETE FROM bids WHERE id = $1", [b.id]);
      await client.query("COMMIT");
      const live = await buildLivePayload(event.id, event.code);
      publish(event.code, "update", live);
      publish(event.code, "bid-undone", { itemId: b.item_id, createdAt: new Date(b.created_at).toISOString() });
      return { ok: true, live };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  });

  /** Buy-now / fixed-price purchases are disabled for Typ A classic auctions. */
  app.post("/api/events/:code/items/:itemId/buy-now", async (_req, reply) => {
    return reply.code(410).send({ error: BUY_NOW_DISABLED_ERROR });
  });

  const bidSchema = z.object({
    itemId: z.string().uuid(),
    amount: z.number().positive(),
    idempotencyKey: z.string().max(128).optional(),
  });

  function readIdempotencyKey(req: import("fastify").FastifyRequest, bodyKey?: string): string | null {
    const rawHeader = req.headers["idempotency-key"];
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const raw = (typeof headerVal === "string" && headerVal.trim() ? headerVal : bodyKey ?? "").trim();
    if (!raw) return null;
    return raw.slice(0, 128);
  }

  app.post("/api/events/:code/bids", { config: rateLimitFor("bid") }, async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) {
      return reply.code(401).send({ error: "Join the event first" });
    }
    const parsed = bidSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const idempotencyKey = readIdempotencyKey(req, parsed.data.idempotencyKey);
    const status = auctionStatus(event.starts_at, event.ends_at);
    if (status !== "open" && !idempotencyKey) {
      return reply.code(400).send({
        error: status === "scheduled" ? "Auction has not started" : "Auction is closed",
      });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Lock the event row FOR UPDATE so anti-sniping extension, idempotency replay, and close checks are strictly atomic.
      const evNow = await client.query(
        "SELECT starts_at, ends_at, now() AS db_now FROM events WHERE id = $1 FOR UPDATE",
        [event.id],
      );
      const evRow = evNow.rows[0];
      if (idempotencyKey) {
        const existingRes = await client.query(
          `SELECT b.id, b.item_id, b.amount, b.created_at
           FROM bids b
           JOIN items i ON i.id = b.item_id
           WHERE (b.event_id = $1 OR i.event_id = $1)
             AND b.guest_id = $2
             AND b.idempotency_key = $3
           LIMIT 1`,
          [event.id, guest.id, idempotencyKey],
        );
        const existing = existingRes.rows[0];
        if (existing) {
          const highNow = await client.query(
            "SELECT COALESCE(MAX(amount), 0) AS high FROM bids WHERE item_id = $1",
            [existing.item_id],
          );
          const leaderNow = await client.query(
            "SELECT guest_id FROM bids WHERE item_id = $1 ORDER BY amount DESC, created_at ASC LIMIT 1",
            [existing.item_id],
          );
          await client.query("ROLLBACK");
          const live = await buildLivePayload(event.id, event.code);
          return {
            ok: true,
            idempotentReplay: true,
            bidId: existing.id as string,
            amount: money(existing.amount),
            currentHigh: money(highNow.rows[0]?.high ?? existing.amount),
            buyNow: false,
            outbid: leaderNow.rows[0]?.guest_id !== guest.id,
            extended: false,
            endsAt: new Date(evRow.ends_at).toISOString(),
            live,
            undoSeconds: BID_UNDO_SECONDS,
          };
        }
      }
      const dbNow = new Date(evRow.db_now);
      const statusNow = auctionStatus(evRow.starts_at, evRow.ends_at, dbNow);
      if (statusNow !== "open") {
        await client.query("ROLLBACK");
        return reply.code(400).send({
          error: statusNow === "scheduled" ? "Auction has not started" : "Auction is closed",
        });
      }
      const itemRes = await client.query(
        "SELECT * FROM items WHERE id = $1 AND event_id = $2 FOR UPDATE",
        [parsed.data.itemId, event.id],
      );
      const item = itemRes.rows[0];
      if (!item) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "Item not found" });
      }
      if (item.closed_at) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "This lot is closed" });
      }
      const highRes = await client.query(
        "SELECT COALESCE(MAX(amount), $1) AS high FROM bids WHERE item_id = $2",
        [item.starting_bid, item.id],
      );
      const bidCountRes = await client.query(
        "SELECT COUNT(*)::int AS c FROM bids WHERE item_id = $1",
        [item.id],
      );
      const currentHigh = money(highRes.rows[0].high);
      const bidCount = bidCountRes.rows[0].c as number;
      const amount = money(parsed.data.amount);
      const minNext =
        bidCount === 0
          ? money(item.starting_bid)
          : money(currentHigh + Number(item.min_increment));
      if (amount < minNext) {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "Bid too low", currentHigh, minNext, outbid: true });
      }
      const ins = await client.query(
        "INSERT INTO bids (item_id, guest_id, amount, source, event_id, idempotency_key) VALUES ($1,$2,$3,'manual',$4,$5) RETURNING *",
        [item.id, guest.id, amount, event.id, idempotencyKey],
      );
      const resolved = await applyProxyBids(client, { ...item, buy_now: null });
      const highNow = await client.query("SELECT COALESCE(MAX(amount), 0) AS high FROM bids WHERE item_id = $1", [item.id]);
      const currentHighNow = money(highNow.rows[0].high);
      let extended = false;
      let effectiveEndsAt = new Date(evRow.ends_at);
      if (shouldTriggerAntiSniping(evRow.ends_at, dbNow)) {
        const extRes = await client.query(
          "UPDATE events SET ends_at = GREATEST(ends_at, now()) + make_interval(secs => $2) WHERE id = $1 RETURNING ends_at",
          [event.id, ANTI_SNIPING_EXTENSION_SECONDS],
        );
        effectiveEndsAt = new Date(extRes.rows[0].ends_at);
        extended = true;
      }
      await client.query("COMMIT");
      const bidderName = publicBidderName({
        name: guest.name,
        displayName: guest.display_name,
        guestNo: guest.guest_no,
      });
      const live = await buildLivePayload(event.id, event.code);
      publish(event.code, "update", live);
      publish(event.code, "bid", {
        amount: currentHighNow,
        itemId: item.id,
        itemTitle: item.title,
        guestName: bidderName,
        createdAt: new Date(ins.rows[0].created_at).toISOString(),
        extended,
        endsAt: effectiveEndsAt.toISOString(),
        extensionSeconds: extended ? ANTI_SNIPING_EXTENSION_SECONDS : 0,
      });
      return {
        ok: true,
        bidId: ins.rows[0].id as string,
        amount,
        currentHigh: currentHighNow,
        buyNow: false,
        outbid: resolved.leaderGuestId !== guest.id,
        extended,
        endsAt: effectiveEndsAt.toISOString(),
        live,
        undoSeconds: BID_UNDO_SECONDS,
      };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  });

  const maxSchema = z.object({ amount: z.number().positive() });

  /** Standing maximum. The server bids the minimum on this guest's behalf, up to the maximum. */
  app.put("/api/events/:code/items/:itemId/max", { config: rateLimitFor("bid") }, async (req, reply) => {
    const { code: rawCode, itemId } = req.params as { code: string; itemId: string };
    if (!z.string().uuid().safeParse(itemId).success) return reply.code(404).send({ error: "Item not found" });
    const event = await getEventByCode(codeOf(rawCode));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    const parsed = maxSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter a maximum" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const evNow = await client.query(
        "SELECT starts_at, ends_at, now() AS db_now FROM events WHERE id = $1 FOR UPDATE",
        [event.id],
      );
      const evRow = evNow.rows[0];
      const dbNow = new Date(evRow.db_now);
      if (auctionStatus(evRow.starts_at, evRow.ends_at, dbNow) !== "open") {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "Auction is closed" });
      }
      const itemRes = await client.query(
        "SELECT * FROM items WHERE id = $1 AND event_id = $2 FOR UPDATE",
        [itemId, event.id],
      );
      const item = itemRes.rows[0];
      if (!item) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "Item not found" });
      }
      if (item.closed_at) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "This lot is closed" });
      }
      const highRes = await client.query(
        "SELECT COALESCE(MAX(amount), $1) AS high, COUNT(*)::int AS c FROM bids WHERE item_id = $2",
        [item.starting_bid, item.id],
      );
      const bidCount = highRes.rows[0].c as number;
      const currentHigh = money(highRes.rows[0].high);
      const minNext = bidCount === 0 ? money(item.starting_bid) : money(currentHigh + Number(item.min_increment));
      const leader = await client.query(
        "SELECT guest_id FROM bids WHERE item_id = $1 ORDER BY amount DESC, created_at ASC LIMIT 1",
        [item.id],
      );
      const leading = leader.rows[0]?.guest_id === guest.id;
      const maxAmount = money(parsed.data.amount);
      const floor = leading ? currentHigh : minNext;
      if (maxAmount + 0.001 < floor) {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "Maximum is below the next bid", minNext: floor, outbid: true });
      }
      await client.query(
        `INSERT INTO max_bids (item_id, guest_id, max_amount)
         VALUES ($1, $2, $3)
         ON CONFLICT (item_id, guest_id) DO UPDATE
           SET max_amount = EXCLUDED.max_amount,
               created_at = CASE WHEN max_bids.cancelled_at IS NOT NULL THEN now() ELSE max_bids.created_at END,
               cancelled_at = NULL,
               updated_at = now()`,
        [item.id, guest.id, maxAmount],
      );
      const resolved = await applyProxyBids(client, { ...item, buy_now: null });
      const highNow = await client.query("SELECT COALESCE(MAX(amount), 0) AS high FROM bids WHERE item_id = $1", [item.id]);
      const currentHighNow = money(highNow.rows[0].high);
      let extended = false;
      let effectiveEndsAt = new Date(evRow.ends_at);
      if (resolved.bidsInserted > 0 && shouldTriggerAntiSniping(evRow.ends_at, dbNow)) {
        const extRes = await client.query(
          "UPDATE events SET ends_at = GREATEST(ends_at, now()) + make_interval(secs => $2) WHERE id = $1 RETURNING ends_at",
          [event.id, ANTI_SNIPING_EXTENSION_SECONDS],
        );
        effectiveEndsAt = new Date(extRes.rows[0].ends_at);
        extended = true;
      }
      await client.query("COMMIT");
      const live = await buildLivePayload(event.id, event.code);
      publish(event.code, "update", live);
      if (extended) {
        publish(event.code, "bid", {
          amount: currentHighNow,
          itemId: item.id,
          itemTitle: item.title,
          guestName: publicBidderName({
            name: guest.name,
            displayName: guest.display_name,
            guestNo: guest.guest_no,
          }),
          createdAt: new Date().toISOString(),
          extended: true,
          endsAt: effectiveEndsAt.toISOString(),
          extensionSeconds: ANTI_SNIPING_EXTENSION_SECONDS,
        });
      }
      return {
        ok: true,
        amount: maxAmount,
        outbid: resolved.leaderGuestId !== guest.id,
        extended,
        endsAt: effectiveEndsAt.toISOString(),
        live,
      };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  });

  app.delete("/api/events/:code/items/:itemId/max", async (req, reply) => {
    const { code: rawCode, itemId } = req.params as { code: string; itemId: string };
    const event = await getEventByCode(codeOf(rawCode));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    await pool.query(
      "UPDATE max_bids SET cancelled_at = now(), updated_at = now() WHERE item_id = $1 AND guest_id = $2 AND cancelled_at IS NULL",
      [itemId, guest.id],
    );
    const live = await buildLivePayload(event.id, event.code);
    publish(event.code, "update", live);
    return { ok: true, live };
  });

  app.get("/api/events/:code/items/:itemId/bids", async (req, reply) => {
    const { code: rawCode, itemId } = req.params as { code: string; itemId: string };
    if (!z.string().uuid().safeParse(itemId).success) return reply.code(404).send({ error: "Item not found" });
    const event = await getEventByCode(codeOf(rawCode));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    const item = await pool.query(
      "SELECT id, min_increment FROM items WHERE id = $1 AND event_id = $2",
      [itemId, event.id],
    );
    if (!item.rows[0]) return reply.code(404).send({ error: "Item not found" });
    const rows = await pool.query(
      `SELECT b.id, b.amount, b.created_at, b.guest_id, g.name, g.display_name, g.guest_no
       FROM bids b JOIN guests g ON g.id = b.guest_id
       WHERE b.item_id = $1
       ORDER BY b.amount DESC, b.created_at ASC`,
      [itemId],
    );
    const snaps = rows.rows.map((r) => ({
      guestId: r.guest_id as string,
      amount: money(r.amount),
      at: new Date(r.created_at).getTime(),
    }));
    const offer = soCloseOffer({ bids: snaps, guestId: guest.id, increment: money(item.rows[0].min_increment) });
    return {
      bids: rows.rows.map((r, i) => {
        const bidderName = publicBidderName({
          name: r.name as string | null,
          displayName: r.display_name as string | null,
          guestNo: r.guest_no as number | null,
        });
        return {
          id: r.id as string,
          rank: i + 1,
          amount: money(r.amount),
          name: bidderName,
          bidderName,
          mine: r.guest_id === guest.id,
          createdAt: new Date(r.created_at).toISOString(),
        };
      }),
      soClose: offer,
    };
  });

  app.put("/api/events/:code/items/:itemId/watch", async (req, reply) => {
    const { code: rawCode, itemId } = req.params as { code: string; itemId: string };
    if (!z.string().uuid().safeParse(itemId).success) return reply.code(404).send({ error: "Item not found" });
    const event = await getEventByCode(codeOf(rawCode));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    const item = await pool.query("SELECT id FROM items WHERE id = $1 AND event_id = $2", [itemId, event.id]);
    if (!item.rows[0]) return reply.code(404).send({ error: "Item not found" });
    await pool.query(
      "INSERT INTO lot_watches (item_id, guest_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [itemId, guest.id],
    );
    return { ok: true, watching: true };
  });

  app.delete("/api/events/:code/items/:itemId/watch", async (req, reply) => {
    const { code: rawCode, itemId } = req.params as { code: string; itemId: string };
    const event = await getEventByCode(codeOf(rawCode));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) return reply.code(401).send({ error: "Join the event first" });
    await pool.query("DELETE FROM lot_watches WHERE item_id = $1 AND guest_id = $2", [itemId, guest.id]);
    return { ok: true, watching: false };
  });

  app.get("/api/events/:code/stream", async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });

    reply.hijack();
    const origin = req.headers.origin;
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      // Same-origin EventSource sends no Origin; cross-origin only for CORS_ORIGINS / PUBLIC_URL.
      ...(isAllowedOrigin(origin, PUBLIC_URL())
        ? { "Access-Control-Allow-Origin": origin!, "Access-Control-Allow-Credentials": "true", Vary: "Origin" }
        : {}),
    });

    const sse = {
      write: (chunk: string) => {
        reply.raw.write(chunk);
      },
      close: () => {
        try {
          reply.raw.end();
        } catch {
          /* */
        }
      },
    };
    const unsub = subscribe(event.code, sse);
    const live = await buildLivePayload(event.id, event.code);
    sse.write(`event: update\ndata: ${JSON.stringify(live)}\n\n`);

    const heartbeat = setInterval(() => {
      try {
        sse.write(`: ping ${Date.now()}\n\n`);
      } catch {
        /* */
      }
    }, 15000);
    const refresh = setInterval(async () => {
      try {
        const next = await buildLivePayload(event.id, event.code);
        sse.write(`event: update\ndata: ${JSON.stringify(next)}\n\n`);
      } catch {
        /* */
      }
    }, 5000);

    req.raw.on("close", () => {
      clearInterval(heartbeat);
      clearInterval(refresh);
      unsub();
    });
  });
}
