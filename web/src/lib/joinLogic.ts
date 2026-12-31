/**
 * Pure helpers for guest Join validation and deep-link preservation (?item= / ?gewerk=).
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type JoinFieldErrors = Partial<Record<"firstName" | "surname" | "email", "required" | "invalid">>;

export type JoinValidationResult =
  | { ok: true; firstName: string; surname: string; email: string }
  | { ok: false; errors: JoinFieldErrors };

export function validateJoinForm(input: {
  firstName: string;
  surname: string;
  email: string;
}): JoinValidationResult {
  const firstName = input.firstName.replace(/\s+/g, " ").trim();
  const surname = input.surname.replace(/\s+/g, " ").trim();
  const email = input.email.trim().toLowerCase();
  const errors: JoinFieldErrors = {};

  if (!firstName) errors.firstName = "required";
  if (!surname) errors.surname = "required";
  if (!email) errors.email = "required";
  else if (!EMAIL_RE.test(email) || email.length > 200) errors.email = "invalid";

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, firstName, surname, email };
}

/**
 * Resolves the post-join destination while preserving table-QR deep links:
 *  - ?gewerk=<id> -> /e/<code>/projects?gewerk=<id>
 *  - ?item=<id>   -> /e/<code>/bid?item=<id>
 *  - otherwise    -> /e/<code>/bid
 */
export function resolvePostJoinPath(code: string, search: string): string {
  const params = new URLSearchParams(search);
  const gewerk = params.get("gewerk")?.trim();
  if (gewerk) {
    return `/e/${code}/projects?gewerk=${encodeURIComponent(gewerk)}`;
  }
  const item = params.get("item")?.trim();
  if (item) {
    return `/e/${code}/bid?item=${encodeURIComponent(item)}`;
  }
  return `/e/${code}/bid`;
}

/** Builds a /e/<code> join link that carries any ?item= or ?gewerk= deep link forward. */
export function joinPathWithDeepLink(
  code: string,
  opts: { search?: string; item?: string | null; gewerk?: string | null } = {},
): string {
  const params = new URLSearchParams(opts.search ?? "");
  const out = new URLSearchParams();
  const gewerk = (opts.gewerk ?? params.get("gewerk"))?.trim();
  const item = (opts.item ?? params.get("item"))?.trim();
  if (gewerk) out.set("gewerk", gewerk);
  else if (item) out.set("item", item);
  const qs = out.toString();
  return qs ? `/e/${code}?${qs}` : `/e/${code}`;
}
