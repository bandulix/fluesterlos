import { FormEvent, useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { api, assetUrl, getGuestToken, GuestMe, LivePayload, setGuestToken } from "../lib/api";
import { JoinFieldErrors, resolvePostJoinPath, validateJoinForm } from "../lib/joinLogic";
import { formatPhoneInput } from "../lib/phoneInput";
import { brand } from "../brand";
import { BrandMark } from "../components/BrandMark";
import { BrandFooter } from "../components/BrandFooter";
import { formatAmount, parseCurrency } from "../lib/money";
import { seedText } from "../lib/projectCopy";
import { formatInZone } from "../lib/time";
import { plural, t } from "../i18n";
import { LangSwitch } from "../guest/LangSwitch";
import "../guest/guest.css";

type JoinResponse = { guest: { token: string } };

/**
 * One screen: mandatory First Name, Surname, and Email Address, plus optional Mobile Number + "Start bidding".
 * Immediate participation with NO confirmation email and NO 6-digit code gate.
 * Preserves table-QR deep links (?item=... / ?gewerk=...) across joining.
 */
export function JoinPage() {
  const { code = "" } = useParams();
  const nav = useNavigate();
  const location = useLocation();
  const postJoinTarget = resolvePostJoinPath(code, location.search);

  const [firstName, setFirstName] = useState("");
  const [surname, setSurname] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [fieldErrors, setFieldErrors] = useState<JoinFieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [event, setEvent] = useState<LivePayload | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (getGuestToken(code)) {
      nav(postJoinTarget, { replace: true });
      return;
    }
    // Still signed in via cookie (e.g. storage cleared, or opened from the home screen)? Go straight in.
    api<GuestMe>(`/api/events/${code}/me`)
      .then((me) => {
        if (cancelled) return;
        if (me.guest?.token) {
          setGuestToken(code, me.guest.token);
          nav(postJoinTarget, { replace: true });
        }
      })
      .catch(() => undefined);
    api<LivePayload>(`/api/events/${code}`)
      .then((d) => !cancelled && setEvent(d))
      .catch((e) => {
        if (cancelled) return;
        if ((e as { status?: number }).status === 404) setNotFound(true);
        else setError((e as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [code, nav, postJoinTarget]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    const check = validateJoinForm({ firstName, surname, email, phone });
    if (!check.ok) {
      setFieldErrors(check.errors);
      const firstBad = check.errors.firstName
        ? "g-first-name"
        : check.errors.surname
          ? "g-surname"
          : check.errors.email
            ? "g-email"
            : "g-phone";
      document.getElementById(firstBad)?.focus();
      return;
    }
    setFieldErrors({});
    setBusy(true);
    try {
      const payload: { firstName: string; surname: string; email: string; phone?: string } = {
        firstName: check.firstName,
        surname: check.surname,
        email: check.email,
      };
      if (check.phone) {
        payload.phone = check.phone;
      }
      const res = await api<JoinResponse>(`/api/events/${code}/join`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setGuestToken(code, res.guest.token);
      nav(postJoinTarget, { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const hero = event?.items.find((it) => it.photoUrl)?.photoUrl;
  const project = event?.projects?.[0] ?? null;
  const ccy = parseCurrency(event?.event.currency);
  const topBar = (
    <header className="g-join-topbar">
      <a
        href={brand.siteUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="g-header-brand"
        aria-label={t("brand.homeAria")}
      >
        <BrandMark />
      </a>
      <LangSwitch />
    </header>
  );

  if (notFound) {
    return (
      <section className="g-page g-join">
        {topBar}
        <div className="g-join-card">
          <p className="g-error" role="alert">{t("join.notFound")}</p>
        </div>
        <BrandFooter variant="guest" />
      </section>
    );
  }

  return (
    <section className="g-page g-join">
      {topBar}
      {hero ? (
        <div className="g-join-hero" aria-hidden="true">
          <img src={assetUrl(hero)} alt="" />
        </div>
      ) : null}
      <div className="g-join-card">
        <p className="g-kicker">{brand.name} · {t("join.kicker")}</p>
        <h1 className="g-join-title">{event?.event.title ?? "\u00a0"}</h1>
        <p className="g-join-mission">{t("join.missionHook")}</p>
        {project && (
          <div
            className="g-join-school"
            role="region"
            aria-label={t("join.schoolProgress", { percent: project.percent })}
          >
            <div className="g-join-school-top">
              <span className="g-join-school-title">
                <span aria-hidden="true">🏫</span>{" "}
                {seedText(project.copyKey, "title", project.title)}
              </span>
              <strong className="g-join-school-pct">{project.percent}%</strong>
            </div>
            <div
              className="g-progress g-join-school-bar"
              role="progressbar"
              aria-valuenow={Math.round(project.percent)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={t("join.schoolProgress", { percent: project.percent })}
            >
              <span style={{ width: `${Math.max(0, Math.min(100, project.percent))}%` }} />
            </div>
            <p className="g-join-school-meta">
              <strong>{formatAmount(project.raised, ccy)}</strong> / {formatAmount(project.target, ccy)}
              {project.remaining > 0 ? ` · ${t("project.remaining", { amount: formatAmount(project.remaining, ccy) })}` : ` · ${t("project.funded")}`}
            </p>
          </div>
        )}
        {event && (
          <div className="g-meta">
            <span>{plural("join.oneItem", "join.items", event.items.length)}</span>
            <span>{formatInZone(event.event.startsAt, event.event.timezone || "Asia/Bangkok")}</span>
          </div>
        )}
        <p className="g-muted g-small">{t("join.requiredNote")}</p>
        <form onSubmit={onSubmit} noValidate className="g-join-fields">
          <div>
            <label className="g-field-label" htmlFor="g-first-name">
              {t("join.firstNameLabel")} <span className="g-field-req" aria-hidden="true">*</span>
            </label>
            <input
              id="g-first-name"
              className="g-big-input g-text-input"
              type="text"
              autoComplete="given-name"
              enterKeyHint="next"
              required
              maxLength={80}
              value={firstName}
              placeholder={t("join.firstNamePlaceholder")}
              onChange={(e) => {
                setFirstName(e.target.value);
                if (fieldErrors.firstName) setFieldErrors((prev) => ({ ...prev, firstName: undefined }));
              }}
              aria-invalid={Boolean(fieldErrors.firstName) || undefined}
              aria-describedby={fieldErrors.firstName ? "g-first-name-err" : undefined}
            />
            {fieldErrors.firstName && (
              <p id="g-first-name-err" className="g-hint-warn g-small" role="alert">
                {t("join.firstNameRequired")}
              </p>
            )}
          </div>

          <div>
            <label className="g-field-label" htmlFor="g-surname">
              {t("join.surnameLabel")} <span className="g-field-req" aria-hidden="true">*</span>
            </label>
            <input
              id="g-surname"
              className="g-big-input g-text-input"
              type="text"
              autoComplete="family-name"
              enterKeyHint="next"
              required
              maxLength={80}
              value={surname}
              placeholder={t("join.surnamePlaceholder")}
              onChange={(e) => {
                setSurname(e.target.value);
                if (fieldErrors.surname) setFieldErrors((prev) => ({ ...prev, surname: undefined }));
              }}
              aria-invalid={Boolean(fieldErrors.surname) || undefined}
              aria-describedby={fieldErrors.surname ? "g-surname-err" : undefined}
            />
            {fieldErrors.surname && (
              <p id="g-surname-err" className="g-hint-warn g-small" role="alert">
                {t("join.surnameRequired")}
              </p>
            )}
          </div>

          <div>
            <label className="g-field-label" htmlFor="g-email">
              {t("join.emailLabel")} <span className="g-field-req" aria-hidden="true">*</span>
            </label>
            <input
              id="g-email"
              className="g-big-input g-text-input"
              type="email"
              inputMode="email"
              autoComplete="email"
              enterKeyHint="next"
              required
              maxLength={200}
              value={email}
              placeholder={t("join.emailPlaceholder")}
              onChange={(e) => {
                setEmail(e.target.value);
                if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
              }}
              aria-invalid={Boolean(fieldErrors.email) || undefined}
              aria-describedby={fieldErrors.email ? "g-email-err" : undefined}
            />
            {fieldErrors.email && (
              <p id="g-email-err" className="g-hint-warn g-small" role="alert">
                {fieldErrors.email === "invalid" ? t("join.emailInvalid") : t("join.emailRequired")}
              </p>
            )}
          </div>

          <div>
            <label className="g-field-label" htmlFor="g-phone">
              {t("join.phoneLabel")}
            </label>
            <input
              id="g-phone"
              className="g-big-input g-text-input"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              enterKeyHint="go"
              maxLength={40}
              value={phone}
              placeholder={t("join.phonePlaceholder")}
              onChange={(e) => {
                setPhone(formatPhoneInput(e.target.value));
                if (fieldErrors.phone) setFieldErrors((prev) => ({ ...prev, phone: undefined }));
              }}
              aria-invalid={Boolean(fieldErrors.phone) || undefined}
              aria-describedby={fieldErrors.phone ? "g-phone-err" : undefined}
            />
            {fieldErrors.phone && (
              <p id="g-phone-err" className="g-hint-warn g-small" role="alert">
                {t("join.phoneInvalid")}
              </p>
            )}
          </div>

          <button className="g-primary" disabled={busy}>
            {busy ? t("join.starting") : t("join.start")}
          </button>
        </form>
        {error && <p className="g-error" role="alert">{error}</p>}
        <p className="g-muted g-small g-center">🔒 {t("join.privacy")}</p>
        <p className="g-muted g-small g-center">{t("join.payNote")}</p>
      </div>
      <BrandFooter variant="guest" />
    </section>
  );
}
