// Geeft een nieuwe installatie een proefsleutel: een paar scans zonder dat de gebruiker eerst een sleutel hoeft te halen.
// Begrensd per installatie, per netwerkadres per dag en met een dagplafond voor iedereen samen, zodat de kosten vastliggen.
import { json, preflight, readJson } from "../_shared/http.ts";
import { db, getSetting } from "../_shared/db.ts";
import { loadTierLimits, secretHash, usageView } from "../_shared/license.ts";

interface TrialSettings {
  enabled: boolean;
  days: number;
  per_ip_per_day: number;
  per_day: number;
}
const DEFAULTS: TrialSettings = { enabled: false, days: 14, per_ip_per_day: 3, per_day: 200 };
const INSTALL_ID_RE = /^[A-Za-z0-9-]{16,64}$/;

function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `TRIAL-${hex.slice(0, 8)}-${hex.slice(8)}`;
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for") || "";
  return forwarded.split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "";
}

function positiveInt(v: unknown, fallback: number): number {
  return Number.isInteger(v) && (v as number) > 0 ? (v as number) : fallback;
}

Deno.serve(async (req) => {
  const early = preflight(req);
  if (early) return early;

  try {
    const parsed = await readJson(req, 2 * 1024);
    if (!parsed.ok) return parsed.response;
    const { installId } = parsed.body;
    if (typeof installId !== "string" || !INSTALL_ID_RE.test(installId)) {
      return json({ valid: false, error: "Invalid request", error_code: "BAD_REQUEST" }, 400);
    }

    const raw = await getSetting<Partial<TrialSettings> | null>("trial", null);
    const settings: TrialSettings = {
      enabled: raw?.enabled === true,
      days: positiveInt(raw?.days, DEFAULTS.days),
      per_ip_per_day: positiveInt(raw?.per_ip_per_day, DEFAULTS.per_ip_per_day),
      per_day: positiveInt(raw?.per_day, DEFAULTS.per_day),
    };
    if (!settings.enabled) return json({ valid: false, error: "Trial is not available", error_code: "TRIAL_OFF" }, 403);

    await loadTierLimits();
    const installHash = await secretHash("proef-installatie", installId);
    const ip = clientIp(req);
    const ipHash = ip ? await secretHash("proef-adres", ip) : null;
    // Zonder deze codes kunnen we niet begrenzen: dan liever geen proef.
    if (!installHash || !ipHash) return json({ valid: false, error: "Trial is not available", error_code: "TRIAL_OFF" }, 403);

    // Dezelfde installatie krijgt dezelfde proefsleutel terug (ook als hij op of verlopen is).
    const { data: existing, error: readError } = await db()
      .from("licenses")
      .select("license_key, expires_at, is_active")
      .eq("source", "trial")
      .eq("install_hash", installHash)
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    if (existing) {
      const expired = !existing.is_active || (existing.expires_at && new Date(existing.expires_at).getTime() <= Date.now());
      if (expired) return json({ valid: false, error: "Trial has ended", error_code: "TRIAL_ENDED" }, 403);
      return json({ valid: true, licenseKey: existing.license_key, ...usageView("trial", 0), expiresAt: existing.expires_at, existing: true });
    }

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const perIp = await db().from("licenses").select("id", { count: "exact", head: true })
      .eq("source", "trial").eq("ip_hash", ipHash).gte("created_at", since);
    const perDay = await db().from("licenses").select("id", { count: "exact", head: true })
      .eq("source", "trial").gte("created_at", since);
    if (perIp.error || perDay.error) throw new Error((perIp.error || perDay.error)!.message);
    if ((perIp.count ?? 0) >= settings.per_ip_per_day || (perDay.count ?? 0) >= settings.per_day) {
      return json({ valid: false, error: "Trial limit reached, please get a free key", error_code: "TRIAL_LIMIT" }, 429);
    }

    const licenseKey = randomKey();
    const expiresAt = new Date(Date.now() + settings.days * 24 * 60 * 60 * 1000).toISOString();
    const { error: insertError } = await db().from("licenses").insert({
      license_key: licenseKey,
      tier: "trial",
      is_active: true,
      source: "trial",
      expires_at: expiresAt,
      install_hash: installHash,
      ip_hash: ipHash,
    });
    if (insertError) throw new Error(insertError.message);

    return json({ valid: true, licenseKey, ...usageView("trial", 0), expiresAt });
  } catch (e) {
    console.error("start-trial mislukt:", e instanceof Error ? e.message : e);
    return json({ valid: false, error: "Trial temporarily unavailable", error_code: "TRIAL_UNAVAILABLE" }, 503);
  }
});
