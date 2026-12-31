import { createHash } from "node:crypto";
import { nanoid } from "nanoid";
import { pool } from "./db.js";
import { safeEqual } from "./hostAuth.js";
import { normalizePhone } from "./phone.js";

export type GuestRow = {
  id: string;
  event_id: string;
  name: string;
  first_name?: string | null;
  surname?: string | null;
  display_name?: string | null;
  email: string | null;
  phone: string | null;
  token: string;
  claimed_at?: Date | null;
  /** Per-event running number; fallback default name is "Guest <guest_no>". */
  guest_no?: number | null;
  /** Name or company as it should appear on a donation receipt. */
  receipt_name?: string | null;
  recognize_public?: boolean;
  public_name?: string;
  show_pledge_amount?: boolean;
  recognition_hidden?: boolean;
  recognition_name?: string;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_MAX_ATTEMPTS = 5;

function httpError(statusCode: number, message: string, fields?: Record<string, string>) {
  return Object.assign(new Error(message), { statusCode, ...(fields ? { fields } : {}) });
}

function isPhoneUniqueViolation(err: unknown): boolean {
  const pg = err as { code?: string; constraint?: string };
  return pg?.code === "23505" && pg?.constraint === "guests_event_phone_uq";
}

function isEmailUniqueViolation(err: unknown): boolean {
  const pg = err as { code?: string; constraint?: string };
  return pg?.code === "23505" && pg?.constraint === "guests_event_email_uq";
}

const PHONE_TAKEN_ERROR = "This mobile number is already registered to another guest";
const EMAIL_TAKEN_ERROR = "This email address is already registered to another guest";

export function tokenFromRequest(req: {
  headers: Record<string, unknown>;
  cookies?: Record<string, string | undefined>;
}): string {
  const header = String(req.headers["x-guest-token"] ?? "");
  const cookieToken = req.cookies?.fl_guest ?? "";
  return header || cookieToken;
}

export async function guestFromRequest(req: {
  headers: Record<string, unknown>;
  cookies?: Record<string, string | undefined>;
}): Promise<GuestRow | null> {
  const token = tokenFromRequest(req);
  if (!token) return null;
  const { rows } = await pool.query("SELECT * FROM guests WHERE token = $1", [token]);
  return (rows[0] as GuestRow | undefined) ?? null;
}

export function normalizeEmail(email: string | null | undefined): string | null {
  const e = String(email ?? "").trim().toLowerCase();
  return e || null;
}

export function isValidEmail(email: string | null | undefined): boolean {
  const e = normalizeEmail(email);
  return Boolean(e && e.length <= 200 && EMAIL_RE.test(e));
}

export function requirePhone(raw: string): string {
  const phone = normalizePhone(raw);
  if (!phone) throw httpError(400, "Please enter a valid phone number");
  return phone;
}

/** Public fallback name when a guest has no chosen name. */
export function defaultGuestName(guestNo: number | null | undefined): string {
  return guestNo ? `Guest ${guestNo}` : "Guest";
}

function cleanPart(raw: string | null | undefined, max = 80): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Chosen board name, trimmed; "" means "use the default". */
function cleanName(name: string | null | undefined): string {
  return cleanPart(name, 120);
}

export type GuestJoinInput = {
  firstName?: unknown;
  surname?: unknown;
  email?: unknown;
  phone?: unknown;
  name?: unknown;
};

export type GuestJoinValidation =
  | {
      ok: true;
      firstName: string;
      surname: string;
      email: string;
      displayName: string;
      name: string;
      phone: string | null;
    }
  | {
      ok: false;
      error: string;
      fields: Partial<Record<"firstName" | "surname" | "email" | "phone", string>>;
    };

/**
 * Validates mandatory join fields: First Name, Surname, and Email Address.
 * Phone is completely optional/nullable.
 */
export function validateGuestJoinInput(input: GuestJoinInput): GuestJoinValidation {
  const firstName = cleanPart(typeof input.firstName === "string" ? input.firstName : "", 80);
  const surname = cleanPart(typeof input.surname === "string" ? input.surname : "", 80);
  const emailRaw = typeof input.email === "string" ? input.email : "";
  const email = normalizeEmail(emailRaw);

  const fields: Partial<Record<"firstName" | "surname" | "email" | "phone", string>> = {};
  if (!firstName) fields.firstName = "First name is required";
  if (!surname) fields.surname = "Surname is required";
  if (!email) fields.email = "Email address is required";
  else if (!isValidEmail(email)) fields.email = "Please enter a valid email address";

  let phone: string | null = null;
  if (input.phone !== undefined && input.phone !== null) {
    if (typeof input.phone !== "string") {
      fields.phone = "Please enter a valid phone number";
    } else {
      const phoneRaw = input.phone.trim();
      if (phoneRaw) {
        const normalized = normalizePhone(phoneRaw);
        if (!normalized) fields.phone = "Please enter a valid phone number";
        else phone = normalized;
      }
    }
  }

  const missing = Object.values(fields);
  if (missing.length > 0) {
    return { ok: false, error: missing[0], fields };
  }

  const displayName = `${firstName} ${surname}`.slice(0, 120);
  const explicitName = cleanName(typeof input.name === "string" ? input.name : "");
  return {
    ok: true,
    firstName,
    surname,
    email: email!,
    displayName,
    name: explicitName || displayName,
    phone,
  };
}

export type GuestIdentitySummary = {
  id: string;
  email: string | null;
  phone: string | null;
  claimed_at?: Date | string | null;
};

export type GuestJoinTargetResolution =
  | { ok: true; targetId: string | null }
  | { ok: false; statusCode: 409; error: string };

/**
 * Resolves how an incoming join interacts with an existing email/token match (`emailMatch`)
 * and an existing `(event_id, phone)` match (`phoneOwner`), preventing unique-index errors
 * and preventing one guest from hijacking another guest's record via a duplicate phone number.
 */
export function resolveGuestJoinTarget(
  emailMatch: GuestIdentitySummary | undefined,
  phoneOwner: GuestIdentitySummary | undefined,
): GuestJoinTargetResolution {
  if (!phoneOwner) {
    return { ok: true, targetId: emailMatch?.id ?? null };
  }
  if (emailMatch) {
    if (phoneOwner.id === emailMatch.id) {
      return { ok: true, targetId: emailMatch.id };
    }
    return { ok: false, statusCode: 409, error: PHONE_TAKEN_ERROR };
  }
  // Allow claiming a host pre-added, unclaimed phone-only record (no email and not yet claimed),
  // but never overwrite another guest who already has a different email or has already claimed the record.
  if (!phoneOwner.email && !phoneOwner.claimed_at) {
    return { ok: true, targetId: phoneOwner.id };
  }
  return { ok: false, statusCode: 409, error: PHONE_TAKEN_ERROR };
}

async function findByEmail(eventId: string, email: string): Promise<GuestRow | undefined> {
  const { rows } = await pool.query(
    `SELECT * FROM guests WHERE event_id = $1 AND lower(email) = lower($2)
     ORDER BY claimed_at DESC NULLS LAST, created_at ASC LIMIT 1`,
    [eventId, email],
  );
  return rows[0] as GuestRow | undefined;
}

async function findByPhone(eventId: string, phone: string): Promise<GuestRow | undefined> {
  const { rows } = await pool.query("SELECT * FROM guests WHERE event_id = $1 AND phone = $2", [eventId, phone]);
  return rows[0] as GuestRow | undefined;
}

/**
 * Host-side add/update (trusted). Works with email-only guests (phone optional/nullable)
 * or legacy phone-based guests.
 */
export async function upsertGuest(opts: {
  eventId: string;
  firstName?: string | null;
  surname?: string | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
}): Promise<GuestRow> {
  const firstName = cleanPart(opts.firstName, 80) || null;
  const surname = cleanPart(opts.surname, 80) || null;
  const email = normalizeEmail(opts.email);
  if (opts.email && opts.email.trim() && !isValidEmail(opts.email)) {
    throw httpError(400, "Please enter a valid email address");
  }
  const phone = opts.phone && opts.phone.trim() ? requirePhone(opts.phone) : null;
  if (!email && !phone) {
    throw httpError(400, "Email address (or phone number) is required");
  }
  const fullName = [firstName, surname].filter(Boolean).join(" ").trim();
  const displayName = fullName || cleanName(opts.name) || null;
  const nameVal = cleanName(opts.name) || fullName || "";

  let row: GuestRow | undefined;
  if (email) row = await findByEmail(opts.eventId, email);
  const phoneOwner = phone ? await findByPhone(opts.eventId, phone) : undefined;
  if (!row && phoneOwner) row = phoneOwner;
  if (row && phoneOwner && phoneOwner.id !== row.id) {
    throw httpError(409, PHONE_TAKEN_ERROR, { phone: PHONE_TAKEN_ERROR });
  }

  if (row) {
    try {
      const upd = await pool.query(
        `UPDATE guests SET
           first_name = COALESCE($2, first_name),
           surname = COALESCE($3, surname),
           display_name = COALESCE($4, display_name),
           name = CASE WHEN $5 <> '' THEN $5 ELSE name END,
           email = COALESCE($6, email),
           phone = COALESCE($7, phone)
         WHERE id = $1 RETURNING *`,
        [row.id, firstName, surname, displayName, nameVal, email, phone],
      );
      return upd.rows[0] as GuestRow;
    } catch (err) {
      if (isPhoneUniqueViolation(err)) {
        throw httpError(409, PHONE_TAKEN_ERROR, { phone: PHONE_TAKEN_ERROR });
      }
      if (isEmailUniqueViolation(err)) {
        throw httpError(409, EMAIL_TAKEN_ERROR, { email: EMAIL_TAKEN_ERROR });
      }
      throw err;
    }
  }

  try {
    const ins = await pool.query(
      `INSERT INTO guests (event_id, name, first_name, surname, display_name, email, phone, token, claimed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL)
       RETURNING *`,
      [opts.eventId, nameVal, firstName, surname, displayName, email, phone, nanoid(24)],
    );
    return ins.rows[0] as GuestRow;
  } catch (err) {
    if (isPhoneUniqueViolation(err)) {
      throw httpError(409, PHONE_TAKEN_ERROR, { phone: PHONE_TAKEN_ERROR });
    }
    if (isEmailUniqueViolation(err)) {
      throw httpError(409, EMAIL_TAKEN_ERROR, { email: EMAIL_TAKEN_ERROR });
    }
    throw err;
  }
}

export type JoinResult = { kind: "joined"; guest: GuestRow };

/**
 * Guest self-join with mandatory First Name, Surname, and Email Address.
 * Immediate access with NO confirmation email and NO 6-digit verification code gate:
 * creates or updates the guest record and returns the session token right away.
 */
export async function joinGuest(opts: {
  eventId: string;
  firstName: string;
  surname: string;
  email: string;
  phone?: string | null;
  name?: string | null;
  presentedToken?: string;
}): Promise<JoinResult> {
  const checked = validateGuestJoinInput(opts);
  if (!checked.ok) throw httpError(400, checked.error);

  const { firstName, surname, email, displayName, name, phone } = checked;

  for (let attempt = 0; attempt < 2; attempt++) {
    // Prefer matching existing guest on this event by email, or by presented token
    // when it matches this email (or has no email yet and no other row owns this email).
    const emailMatch = await findByEmail(opts.eventId, email);
    let row: GuestRow | undefined = emailMatch;
    if (!row && opts.presentedToken) {
      const byTok = await pool.query(
        "SELECT * FROM guests WHERE token = $1 AND event_id = $2",
        [opts.presentedToken, opts.eventId],
      );
      const tokRow = byTok.rows[0] as GuestRow | undefined;
      if (tokRow && (!tokRow.email || tokRow.email.toLowerCase() === email)) {
        row = tokRow;
      }
    }

    const phoneOwner = phone ? await findByPhone(opts.eventId, phone) : undefined;
    const resolved = resolveGuestJoinTarget(row, phoneOwner);
    if (!resolved.ok) {
      throw httpError(resolved.statusCode, resolved.error, { phone: resolved.error });
    }
    if (!row && phoneOwner && resolved.targetId === phoneOwner.id) {
      row = phoneOwner;
    }

    if (row) {
      const prevDisplay = (row.display_name ?? "").trim();
      const isDefaultOrUnedited =
        !row.name ||
        row.name === defaultGuestName(row.guest_no) ||
        (prevDisplay !== "" && row.name === prevDisplay) ||
        Boolean(opts.name && opts.name.trim());
      const nextName = isDefaultOrUnedited ? name : row.name;
      try {
        const upd = await pool.query(
          `UPDATE guests SET
             first_name = $2,
             surname = $3,
             display_name = $4,
             name = $5,
             email = $6,
             phone = COALESCE($7, phone),
             claimed_at = COALESCE(claimed_at, now())
           WHERE id = $1 RETURNING *`,
          [row.id, firstName, surname, displayName, nextName, email, phone],
        );
        return { kind: "joined", guest: upd.rows[0] as GuestRow };
      } catch (err) {
        if (attempt === 0 && (isEmailUniqueViolation(err) || isPhoneUniqueViolation(err))) {
          continue;
        }
        if (isPhoneUniqueViolation(err)) {
          throw httpError(409, PHONE_TAKEN_ERROR, { phone: PHONE_TAKEN_ERROR });
        }
        if (isEmailUniqueViolation(err)) {
          const existing = await findByEmail(opts.eventId, email);
          if (existing && (!phone || existing.phone === phone)) {
            return { kind: "joined", guest: existing };
          }
          throw httpError(409, EMAIL_TAKEN_ERROR, { email: EMAIL_TAKEN_ERROR });
        }
        throw err;
      }
    }

    try {
      const ins = await pool.query(
        `INSERT INTO guests (event_id, name, first_name, surname, display_name, email, phone, token, claimed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
         RETURNING *`,
        [opts.eventId, name, firstName, surname, displayName, email, phone, nanoid(24)],
      );
      return { kind: "joined", guest: ins.rows[0] as GuestRow };
    } catch (err) {
      if (attempt === 0 && (isEmailUniqueViolation(err) || isPhoneUniqueViolation(err))) {
        continue;
      }
      if (isPhoneUniqueViolation(err)) {
        throw httpError(409, PHONE_TAKEN_ERROR, { phone: PHONE_TAKEN_ERROR });
      }
      if (isEmailUniqueViolation(err)) {
        const existing = await findByEmail(opts.eventId, email);
        if (existing && (!phone || existing.phone === phone)) {
          return { kind: "joined", guest: existing };
        }
        throw httpError(409, EMAIL_TAKEN_ERROR, { email: EMAIL_TAKEN_ERROR });
      }
      throw err;
    }
  }

  throw httpError(500, "Could not complete guest join");
}

/** True when the guest has a real display/board name (not just "Guest <n>"). */
export function hasChosenName(g: { name: string; guest_no?: number | null }): boolean {
  const n = g.name.trim();
  return n !== "" && n !== defaultGuestName(g.guest_no);
}

/** Guest updates their board/display name later (inline on the bid page). */
export async function setGuestName(guestId: string, nameRaw: string): Promise<GuestRow> {
  const name = cleanName(nameRaw);
  const upd = await pool.query(
    `UPDATE guests
     SET name = CASE
           WHEN $2 <> '' THEN $2
           WHEN NULLIF(btrim(COALESCE(first_name, '') || ' ' || COALESCE(surname, '')), '') IS NOT NULL
             THEN btrim(COALESCE(first_name, '') || ' ' || COALESCE(surname, ''))
           ELSE 'Guest ' || guest_no
         END,
         display_name = CASE
           WHEN $2 <> '' THEN $2
           WHEN NULLIF(btrim(COALESCE(first_name, '') || ' ' || COALESCE(surname, '')), '') IS NOT NULL
             THEN btrim(COALESCE(first_name, '') || ' ' || COALESCE(surname, ''))
           ELSE display_name
         END
     WHERE id = $1 RETURNING *`,
    [guestId, name],
  );
  if (!upd.rows[0]) throw httpError(404, "Guest not found");
  return upd.rows[0] as GuestRow;
}

/** Name or company printed on a donation receipt. Empty clears it. */
export async function setGuestReceiptName(guestId: string, nameRaw: string): Promise<GuestRow> {
  const name = String(nameRaw ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  const upd = await pool.query("UPDATE guests SET receipt_name = $2 WHERE id = $1 RETURNING *", [
    guestId,
    name || null,
  ]);
  if (!upd.rows[0]) throw httpError(404, "Guest not found");
  await pool.query(
    `UPDATE invoices SET receipt_name = $2
     WHERE guest_id = $1 AND status <> 'paid'`,
    [guestId, name || null],
  );
  return upd.rows[0] as GuestRow;
}

/** Guest updates their email address. */
export async function setGuestEmail(guestId: string, emailRaw: string): Promise<GuestRow> {
  const email = normalizeEmail(emailRaw);
  if (!email || !isValidEmail(email)) throw httpError(400, "Please enter a valid email address");
  try {
    const upd = await pool.query("UPDATE guests SET email = $2 WHERE id = $1 RETURNING *", [guestId, email]);
    return upd.rows[0] as GuestRow;
  } catch (err) {
    if (isEmailUniqueViolation(err)) {
      throw httpError(409, EMAIL_TAKEN_ERROR, { email: EMAIL_TAKEN_ERROR });
    }
    throw err;
  }
}

export function hashCode(guestId: string, code: string): string {
  return createHash("sha256").update(`${guestId}:${code}`, "utf8").digest("hex");
}

/** Kept for API compatibility; new-device code gate is removed so this returns pending legacy codes if any. */
export async function pendingLoginRequests(eventId: string) {
  const { rows } = await pool.query(
    `SELECT c.id, c.desk_code, c.delivery, c.created_at, c.expires_at, c.attempts,
            g.name, g.phone, g.email
     FROM guest_login_codes c
     JOIN guests g ON g.id = c.guest_id
     WHERE g.event_id = $1 AND c.used_at IS NULL AND c.expires_at > now() AND c.desk_code IS NOT NULL
     ORDER BY c.created_at DESC`,
    [eventId],
  );
  return rows.map((r) => ({
    id: r.id as string,
    code: r.desk_code as string,
    delivery: r.delivery as "email" | "desk",
    guestName: r.name as string,
    phone: (r.phone as string | null) ?? null,
    email: (r.email as string | null) ?? null,
    attempts: r.attempts as number,
    requestedAt: new Date(r.created_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
  }));
}

export async function verifyGuestCode(opts: {
  eventId: string;
  phone: string;
  code: string;
  name: string;
}): Promise<GuestRow> {
  const phone = normalizePhone(opts.phone);
  const guest = phone ? await findByPhone(opts.eventId, phone) : undefined;
  if (!guest) throw httpError(400, "Invalid or expired code");

  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const c = await client.query(
      `SELECT id, code_hash, attempts FROM guest_login_codes
       WHERE guest_id = $1 AND used_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [guest.id],
    );
    const row = c.rows[0] as { id: string; code_hash: string; attempts: number } | undefined;
    if (!row || row.attempts >= CODE_MAX_ATTEMPTS) {
      await client.query("COMMIT");
      inTx = false;
      throw httpError(400, "Invalid or expired code — request a new one");
    }
    const ok = safeEqual(row.code_hash, hashCode(guest.id, opts.code.trim()));
    if (!ok) {
      await client.query(
        `UPDATE guest_login_codes SET attempts = attempts + 1,
           used_at = CASE WHEN attempts + 1 >= $2 THEN now() ELSE used_at END,
           desk_code = CASE WHEN attempts + 1 >= $2 THEN NULL ELSE desk_code END
         WHERE id = $1`,
        [row.id, CODE_MAX_ATTEMPTS],
      );
      await client.query("COMMIT");
      inTx = false;
      throw httpError(400, "Invalid or expired code");
    }
    await client.query("UPDATE guest_login_codes SET used_at = now(), desk_code = NULL WHERE id = $1", [row.id]);
    const claimed = await client.query(
      "UPDATE guests SET claimed_at = COALESCE(claimed_at, now()) WHERE id = $1 RETURNING *",
      [guest.id],
    );
    await client.query("COMMIT");
    inTx = false;
    return (claimed.rows[0] as GuestRow | undefined) ?? guest;
  } catch (e) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
    }
    throw e;
  } finally {
    client.release();
  }
}

/** Opaque, per-event key for "is this guest the current leader" without exposing guest ids. */
export function leaderKey(eventId: string, guestId: string): string {
  return createHash("sha256").update(`leader:${eventId}:${guestId}`).digest("hex").slice(0, 16);
}
