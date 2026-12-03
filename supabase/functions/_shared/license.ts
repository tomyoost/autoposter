// Licentiecontrole en gebruikstellers.
//
// Sleutels komen van Gumroad zelf (licentiesleutels aan op het product). De server controleert ze bij
// Gumroad en onthoudt de uitkomst in public.licenses. Handmatige sleutels (source = 'manual') blijven werken.
import { db, getSetting } from "./db.ts";

/** "trial" = de eerste scans zonder sleutel (start-trial); alle andere tiers horen bij een sleutel. */
export type Tier = "trial" | "free" | "starter" | "pro";

/** AI-analyses per maand zoals de klant ze ziet (-1 = onbeperkt). Standaard; de echte waarden staan in app_settings.tier_limits. */
export const ANALYSIS_LIMITS: Record<Tier, number> = { trial: 2, free: 3, starter: 50, pro: -1 };
/** Tekstgeneraties (beschrijving/titel) per maand zoals de klant ze ziet (-1 = onbeperkt). */
export const GENERATION_LIMITS: Record<Tier, number> = { trial: 10, free: 15, starter: 250, pro: -1 };

type LimitTable = { analysis: Record<Tier, number>; generation: Record<Tier, number> };
const TIERS: Tier[] = ["trial", "free", "starter", "pro"];

/** Leest de grenzen uit app_settings (60 s cache). Zo gaan ze op de omzetdag in één update om, zonder nieuwe versie. */
export async function loadTierLimits(): Promise<void> {
  const raw = await getSetting<unknown>("tier_limits", null);
  if (!raw || typeof raw !== "object") return;
  const table = raw as Partial<LimitTable>;
  for (const kind of ["analysis", "generation"] as const) {
    const target = kind === "analysis" ? ANALYSIS_LIMITS : GENERATION_LIMITS;
    for (const tier of TIERS) {
      const v = table[kind]?.[tier];
      if (Number.isInteger(v) && (v as number) >= -1) target[tier] = v as number;
    }
  }
}
/** Grens voor redelijk gebruik bij "onbeperkt" (Pro): beschermt tegen gedeelde of gelekte sleutels. */
const FAIR_USE_ANALYSES = 2000;
const FAIR_USE_GENERATIONS = 6000;

/** De grens die de server echt toepast. */
export function enforcedLimit(kind: "analysis" | "generation", tier: Tier): number {
  const shown = kind === "analysis" ? ANALYSIS_LIMITS[tier] : GENERATION_LIMITS[tier];
  if (shown !== -1) return shown;
  return kind === "analysis" ? FAIR_USE_ANALYSES : FAIR_USE_GENERATIONS;
}

const GUMROAD_KEY_RE = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;
const ANY_KEY_RE = /^[A-Z0-9][A-Z0-9-]{4,62}[A-Z0-9]$/;
const GUMROAD_VERIFY_URL = "https://api.gumroad.com/v2/licenses/verify";

const CACHE_MS = 6 * 60 * 60 * 1000; // zo lang vertrouwen we een eerdere Gumroad-controle
const NOT_FOUND_CACHE_MS = 5 * 60 * 1000; // onbekende sleutels niet steeds opnieuw bij Gumroad navragen
const notFoundCache = new Map<string, number>();
const GRACE_MS = 72 * 60 * 60 * 1000; // zo lang mag het als Gumroad onbereikbaar is
const REFRESH_MIN_MS = 60 * 1000; // vaker dan dit dwingt "refresh" geen nieuwe controle af

export type LicenseErrorCode =
  | "NO_LICENSE"
  | "BAD_FORMAT"
  | "INVALID_LICENSE"
  | "LICENSE_INACTIVE"
  | "LICENSE_EXPIRED"
  | "VERIFY_UNAVAILABLE";

export interface ResolvedLicense {
  id: string;
  tier: Tier;
  expiresAt: string | null;
  /** Proefsleutel met een totaal aantal scans voor de hele looptijd (niet per kalendermaand). */
  totalCap?: number | null;
  /** Scans van deze sleutel in eerdere kalendermaanden (alleen gevuld bij totalCap). */
  usedBefore?: number;
  /** Reeks waar de sleutel bij hoort (bijvoorbeeld de makers van december); voor de gezamenlijke grens. */
  batch?: string | null;
}

export type ResolveResult =
  | { ok: true; license: ResolvedLicense }
  | { ok: false; code: LicenseErrorCode; message: string };

interface LicenseRow {
  id: string;
  tier: Tier;
  is_active: boolean;
  expires_at: string | null;
  source: "manual" | "gumroad" | "trial";
  gumroad_product_id: string | null;
  verified_at: string | null;
  status_reason: string | null;
  created_at?: string | null;
  /** Handmatige sleutel met een vaste looptijd (bijvoorbeeld een gratis maand voor een maker). */
  access_days?: number | null;
  tier_after?: Tier | null;
  /** Hoogste aantal scans in totaal zolang de looptijd loopt. Leeg = de gewone maandgrens van de tier. */
  total_cap?: number | null;
  batch?: string | null;
}

interface ProductRow {
  product_id: string;
  default_tier: Tier;
  variant_tiers: Array<{ match: string; tier: Tier }> | null;
  /** Eenmalige aankoop met een vaste looptijd (bundel): zoveel dagen na de aankoop stopt de betaalde tier. */
  access_days: number | null;
  /** Tier na afloop van access_days. Leeg = de sleutel vervalt dan helemaal. */
  tier_after: Tier | null;
  /** De looptijd geldt één keer per koper: een latere aankoop van dezelfde koper krijgt meteen tier_after. */
  once_per_buyer: boolean | null;
}

type GumroadOutcome =
  | {
    kind: "found";
    active: boolean;
    reason: string | null;
    tier: Tier;
    productId: string;
    saleId: string | null;
    accessUntil: string | null;
    uses: number | null;
    /** Alleen bij producten met een vaste looptijd: aankoopmoment en een code van de koper (geen e-mailadres). */
    purchasedAt?: string | null;
    buyerHash?: string | null;
  }
  | { kind: "not_found" }
  | { kind: "unavailable" };

const MESSAGES: Record<LicenseErrorCode, string> = {
  NO_LICENSE: "License key required",
  BAD_FORMAT: "Invalid license key",
  INVALID_LICENSE: "Invalid license key",
  LICENSE_INACTIVE: "License is no longer active",
  LICENSE_EXPIRED: "License has expired",
  VERIFY_UNAVAILABLE: "License check temporarily unavailable, please try again",
};

function fail(code: LicenseErrorCode, message?: string): ResolveResult {
  return { ok: false, code, message: message || MESSAGES[code] };
}

export function normalizeKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toUpperCase();
  return key.length > 0 ? key : null;
}

/** HTTP-status voor een licentiefout in analyze-image en generate-listing. */
export function licenseErrorStatus(code: LicenseErrorCode): number {
  if (code === "NO_LICENSE") return 401;
  if (code === "VERIFY_UNAVAILABLE") return 503;
  return 403;
}

function fromRow(row: LicenseRow, usedBefore = 0): ResolveResult {
  if (!row.is_active) return fail("LICENSE_INACTIVE");
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return fail("LICENSE_EXPIRED");
  const license: ResolvedLicense = { id: row.id, tier: row.tier, expiresAt: row.expires_at };
  if (Number.isInteger(row.total_cap) && (row.total_cap as number) > 0) {
    license.totalCap = row.total_cap as number;
    license.usedBefore = usedBefore;
    license.batch = row.batch ?? null;
  }
  return { ok: true, license };
}

/** Scans van deze sleutel in kalendermaanden vóór de huidige (voor sleutels met een totaalgrens). */
async function scansBeforeThisMonth(licenseId: string): Promise<number> {
  const { data, error } = await db()
    .from("license_usage")
    .select("listings_count")
    .eq("license_id", licenseId)
    .lt("month_year", currentMonth());
  if (error) throw new Error(error.message);
  return ((data ?? []) as Array<{ listings_count: number | null }>).reduce((sum, r) => sum + (r.listings_count ?? 0), 0);
}

/** Grens voor analyses in deze kalendermaand: de maandgrens van de tier, of wat er nog over is van de totaalgrens. */
export function analysisLimitFor(license: ResolvedLicense): number {
  if (license.totalCap == null) return enforcedLimit("analysis", license.tier);
  return Math.max(0, license.totalCap - (license.usedBefore ?? 0));
}

/** Grens voor AI-teksten per maand. Proefsleutels: drie keer hun aantal scans, zodat ook dat niet uit de hand loopt. */
export function generationLimitFor(license: ResolvedLicense): number {
  if (license.totalCap == null) return enforcedLimit("generation", license.tier);
  return license.totalCap * 3;
}

/**
 * Gezamenlijke grens voor een reeks proefsleutels (app_settings.batch_budgets: { "<reeks>": <aantal scans> }).
 * true = er mag nog een scan bij. Staat er geen grens voor de reeks, dan geldt alleen de grens per sleutel.
 * Lukt het tellen niet, dan false: bij een harde kostengrens liever een scan te weinig dan te veel.
 */
export async function batchHasBudget(license: ResolvedLicense): Promise<boolean> {
  if (license.totalCap == null || !license.batch) return true;
  const budgets = await getSetting<Record<string, unknown> | null>("batch_budgets", null);
  const max = budgets ? budgets[license.batch] : undefined;
  if (!Number.isInteger(max)) return true;
  const { data, error } = await db().rpc("capped_scans_total", { p_batch: license.batch });
  if (error || !Number.isInteger(data)) {
    console.error("gezamenlijke grens niet te tellen:", error?.message ?? "geen getal");
    return false;
  }
  return (data as number) < (max as number);
}

/** Wat de klant ziet: per maand, of bij een totaalgrens het totaal over de hele looptijd. */
export function usageViewFor(license: ResolvedLicense, usedThisMonth: number): UsageView {
  if (license.totalCap == null) return usageView(license.tier, usedThisMonth);
  const total = (license.usedBefore ?? 0) + usedThisMonth;
  return {
    tier: license.tier,
    usageCount: total,
    usageLimit: license.totalCap,
    usageLeft: Math.max(0, license.totalCap - total),
    canUseAI: total < license.totalCap,
  };
}

/**
 * Handmatige sleutel met een vaste looptijd: de looptijd start bij het eerste gebruik (niet bij het aanmaken),
 * en na afloop werkt de sleutel door op tier_after. Zonder access_days gedraagt de sleutel zich zoals altijd.
 */
async function resolveManual(row: LicenseRow): Promise<ResolveResult> {
  const days = row.access_days;
  if (!row.is_active || !Number.isInteger(days) || (days as number) <= 0) return fromRow(row);
  const now = Date.now();

  if (!row.expires_at) {
    const expiresAt = new Date(now + (days as number) * 24 * 60 * 60 * 1000).toISOString();
    const { error } = await db()
      .from("licenses")
      .update({ expires_at: expiresAt, first_used_at: new Date(now).toISOString() })
      .eq("id", row.id);
    if (error) {
      console.error("looptijd niet te starten:", error.message);
      return fail("VERIFY_UNAVAILABLE");
    }
    return fromRow({ ...row, expires_at: expiresAt });
  }

  if (new Date(row.expires_at).getTime() <= now && row.tier_after) {
    const { error } = await db()
      .from("licenses")
      .update({ tier: row.tier_after, expires_at: null, access_days: null, total_cap: null, status_reason: "access period ended" })
      .eq("id", row.id);
    if (error) {
      console.error("sleutel niet om te zetten na de looptijd:", error.message);
      return fail("VERIFY_UNAVAILABLE");
    }
    return fromRow({ ...row, tier: row.tier_after, expires_at: null, total_cap: null });
  }
  // Totaalgrens: tel de scans uit eerdere kalendermaanden mee. Lukt dat niet, dan liever geen toegang dan te veel.
  if (Number.isInteger(row.total_cap) && (row.total_cap as number) > 0) {
    try {
      return fromRow(row, await scansBeforeThisMonth(row.id));
    } catch (e) {
      console.error("eerdere scans niet te tellen:", e instanceof Error ? e.message : e);
      return fail("VERIFY_UNAVAILABLE");
    }
  }
  return fromRow(row);
}

function tierForPurchase(product: ProductRow, variants: unknown): Tier {
  const text = (typeof variants === "string" ? variants : JSON.stringify(variants ?? "")).toLowerCase();
  for (const rule of product.variant_tiers ?? []) {
    const word = rule.match.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${word}\\b`).test(text)) return rule.tier;
  }
  return product.default_tier;
}

/**
 * Gumroad zet bij opzeggen de einddatum van de betaalde periode in subscription_cancelled_at,
 * bij een definitief mislukte betaling subscription_failed_at, en bij beëindigen subscription_ended_at.
 * Toegang loopt tot de vroegste van die datums; ligt die in het verleden, dan is de licentie niet meer geldig.
 */
function membershipEnd(p: Record<string, unknown>): Date | null {
  const dates = [p.subscription_ended_at, p.subscription_cancelled_at, p.subscription_failed_at]
    .filter((v) => typeof v === "string" && v.length > 0)
    .map((v) => new Date(v as string))
    .filter((d) => !Number.isNaN(d.getTime()));
  if (dates.length === 0) return null;
  return new Date(Math.min(...dates.map((d) => d.getTime())));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Einde van de vaste looptijd van een eenmalige aankoop (bundel met 1 maand Starter).
 * Telt vanaf het aankoopmoment bij Gumroad; ontbreekt dat, dan vanaf het moment dat wij de sleutel voor het eerst zagen.
 * null = dit product heeft geen vaste looptijd.
 */
export function fixedAccessEnd(product: Pick<ProductRow, "access_days">, p: Record<string, unknown>, firstSeen: string | null): Date | null {
  const days = product.access_days;
  if (!Number.isInteger(days) || (days as number) <= 0) return null;
  const candidates = [p.sale_timestamp, p.created_at, firstSeen];
  for (const v of candidates) {
    if (typeof v !== "string" || v.length === 0) continue;
    const start = new Date(v);
    if (!Number.isNaN(start.getTime())) return new Date(start.getTime() + (days as number) * DAY_MS);
  }
  return new Date(Date.now() + (days as number) * DAY_MS);
}

/**
 * Onomkeerbare code van het e-mailadres van de koper, met de servicesleutel als geheim (HMAC-SHA-256).
 * Alleen gebruikt om te zien of dezelfde koper de bundelmaand al had. Het e-mailadres zelf slaan we niet op.
 */
/** Onomkeerbare code (HMAC-SHA-256) met de servicesleutel als geheim. null als het niet lukt. */
export async function secretHash(label: string, value: string): Promise<string | null> {
  const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret || !value) return null;
  try {
    const enc = new TextEncoder();
    const hmacKey = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", hmacKey, enc.encode(label + ":" + value));
    return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch (e) {
    console.error("code niet te maken:", e instanceof Error ? e.message : e);
    return null;
  }
}

async function buyerHashFor(email: unknown): Promise<string | null> {
  if (typeof email !== "string" || !email.includes("@")) return null;
  return secretHash("bundel-koper", email.trim().toLowerCase());
}

/** Had deze koper al een eerdere, niet terugbetaalde aankoop van een product met een vaste looptijd? */
async function fixedAccessAlreadyUsed(buyerHash: string, key: string, purchasedAt: string, productIds: string[]): Promise<boolean> {
  const { data, error } = await db()
    .from("licenses")
    .select("id")
    .eq("buyer_hash", buyerHash)
    .eq("is_active", true)
    .neq("license_key", key)
    .lt("purchased_at", purchasedAt)
    .in("gumroad_product_id", productIds)
    .limit(1);
  if (error) {
    console.error("eerdere bundelaankoop niet na te gaan:", error.message);
    return false; // bij twijfel in het voordeel van de koper
  }
  return (data ?? []).length > 0;
}

function inactiveReason(p: Record<string, unknown>): string | null {
  if (p.refunded === true) return "refunded";
  if (p.chargebacked === true) return "chargeback";
  if (p.disputed === true && p.dispute_won !== true) return "disputed";
  const end = membershipEnd(p);
  if (end && end.getTime() <= Date.now()) {
    if (p.subscription_failed_at) return "payment failed";
    if (p.subscription_cancelled_at) return "subscription cancelled";
    return "subscription ended";
  }
  return null;
}

async function verifyWithGumroad(
  key: string,
  preferredProductId: string | null,
  countUse: boolean,
  firstSeen: string | null,
): Promise<GumroadOutcome> {
  const { data, error } = await db()
    .from("gumroad_products")
    .select("product_id, default_tier, variant_tiers, access_days, tier_after, once_per_buyer")
    .eq("is_active", true);
  const products = (data ?? []) as ProductRow[];
  if (error || products.length === 0) {
    console.error("gumroad_products niet te lezen of leeg:", error?.message ?? "geen producten");
    return { kind: "unavailable" };
  }
  products.sort((a, b) => (a.product_id === preferredProductId ? -1 : b.product_id === preferredProductId ? 1 : 0));

  let unavailable = false;
  for (const product of products) {
    let res: Response;
    try {
      res = await fetch(GUMROAD_VERIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          product_id: product.product_id,
          license_key: key,
          increment_uses_count: countUse ? "true" : "false",
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      console.error("Gumroad onbereikbaar:", e instanceof Error ? e.message : e);
      unavailable = true;
      continue;
    }

    const body = await res.json().catch(() => null);
    const message = typeof body?.message === "string" ? body.message : "";

    if (body && body.success === false) {
      // Sleutel hoort bij dit product maar is uitgezet of de toegang is ingetrokken.
      if (/disabled|access to the purchase .* has expired/i.test(message)) {
        return {
          kind: "found", active: false, reason: message, tier: product.default_tier,
          productId: product.product_id, saleId: null, accessUntil: null, uses: null,
        };
      }
      if (/does not exist/i.test(message)) continue; // niet van dit product: probeer het volgende
    }

    if (!res.ok || !body?.success || typeof body.purchase !== "object" || body.purchase === null) {
      console.error("Onverwacht antwoord van Gumroad, status", res.status, message.slice(0, 120));
      unavailable = true;
      continue;
    }

    const purchase = body.purchase as Record<string, unknown>;
    let reason = inactiveReason(purchase);
    let tier = tierForPurchase(product, purchase.variants);
    let end = membershipEnd(purchase);

    // Bundel: de betaalde tier geldt een vast aantal dagen vanaf de aankoop.
    const fixedEnd = fixedAccessEnd(product, purchase, firstSeen);
    let purchasedAt: string | null = null;
    let buyerHash: string | null = null;
    if (fixedEnd && reason === null) {
      purchasedAt = new Date(fixedEnd.getTime() - (product.access_days as number) * DAY_MS).toISOString();
      const running = fixedEnd.getTime() > Date.now();
      let usedBefore = false;
      if (product.once_per_buyer === true) {
        buyerHash = await buyerHashFor(purchase.email);
        if (buyerHash && running) {
          const fixedIds = products.filter((x) => Number.isInteger(x.access_days)).map((x) => x.product_id);
          usedBefore = await fixedAccessAlreadyUsed(buyerHash, key, purchasedAt, fixedIds);
        }
      }
      if (running && !usedBefore) {
        if (!end || fixedEnd.getTime() < end.getTime()) end = fixedEnd;
      } else if (product.tier_after) {
        tier = product.tier_after; // looptijd voorbij of al eerder gehad: de sleutel werkt door op de lagere tier
        end = null;
      } else {
        reason = usedBefore ? "fixed access already used by this buyer" : "access period ended";
      }
    }

    return {
      kind: "found",
      active: reason === null,
      reason,
      tier,
      productId: product.product_id,
      saleId: (purchase.sale_id as string) || (purchase.id as string) || null,
      accessUntil: end && end.getTime() > Date.now() ? end.toISOString() : null,
      uses: typeof body.uses === "number" ? body.uses : null,
      purchasedAt,
      buyerHash,
    };
  }
  return unavailable ? { kind: "unavailable" } : { kind: "not_found" };
}

/**
 * Zoekt en controleert een licentiesleutel.
 * refresh = true: controleer opnieuw bij Gumroad als de vorige controle ouder is dan een minuut
 * (gebruikt bij activeren en na upgraden).
 */
export async function resolveLicense(rawKey: unknown, opts: { refresh?: boolean } = {}): Promise<ResolveResult> {
  await loadTierLimits();
  const key = normalizeKey(rawKey);
  if (!key) return fail("NO_LICENSE");
  if (!ANY_KEY_RE.test(key)) return fail("BAD_FORMAT");

  const { data: found, error } = await db()
    .from("licenses")
    .select("id, tier, is_active, expires_at, source, gumroad_product_id, verified_at, status_reason, created_at, access_days, tier_after, total_cap, batch")
    .eq("license_key", key)
    .maybeSingle();
  if (error) {
    console.error("licenses niet te lezen:", error.message);
    return fail("VERIFY_UNAVAILABLE");
  }
  const row = found as LicenseRow | null;

  if (row && row.source !== "gumroad") return resolveManual(row);
  if (!row && !GUMROAD_KEY_RE.test(key)) return fail("INVALID_LICENSE");

  const age = row?.verified_at ? Date.now() - new Date(row.verified_at).getTime() : Number.POSITIVE_INFINITY;
  const accessEnded = !!row?.expires_at && new Date(row.expires_at).getTime() <= Date.now();
  const needsCheck = !row || age > CACHE_MS || accessEnded || (opts.refresh === true && age > REFRESH_MIN_MS);
  if (row && !needsCheck) return fromRow(row);

  const cachedMiss = notFoundCache.get(key);
  if (!row && cachedMiss && Date.now() - cachedMiss < NOT_FOUND_CACHE_MS) return fail("INVALID_LICENSE");

  // Bij activeren telt Gumroad het aantal activaties mee (zo zien we gedeelde sleutels).
  const outcome = await verifyWithGumroad(key, row?.gumroad_product_id ?? null, opts.refresh === true, row?.created_at ?? null);
  const now = new Date().toISOString();

  if (outcome.kind === "unavailable") {
    if (row && age < GRACE_MS) return fromRow(row);
    return fail("VERIFY_UNAVAILABLE");
  }

  if (outcome.kind === "not_found") {
    if (row) {
      await db().from("licenses").update({ is_active: false, verified_at: now, status_reason: "not found at Gumroad" }).eq("id", row.id);
      return fail("LICENSE_INACTIVE");
    }
    notFoundCache.set(key, Date.now());
    if (notFoundCache.size > 5000) notFoundCache.clear();
    return fail("INVALID_LICENSE");
  }

  const { data: saved, error: saveError } = await db()
    .from("licenses")
    .upsert(
      {
        license_key: key,
        tier: outcome.tier,
        is_active: outcome.active,
        source: "gumroad",
        gumroad_product_id: outcome.productId,
        gumroad_sale_id: outcome.saleId,
        verified_at: now,
        status_reason: outcome.reason,
        expires_at: outcome.accessUntil,
        ...(outcome.uses !== null ? { gumroad_uses: outcome.uses } : {}),
        ...(outcome.purchasedAt ? { purchased_at: outcome.purchasedAt } : {}),
        ...(outcome.buyerHash ? { buyer_hash: outcome.buyerHash } : {}),
      },
      { onConflict: "license_key" },
    )
    .select("id, tier, is_active, expires_at, source, gumroad_product_id, verified_at, status_reason")
    .single();
  if (saveError || !saved) {
    console.error("licentie niet op te slaan:", saveError?.message);
    return fail("VERIFY_UNAVAILABLE");
  }
  return fromRow(saved as LicenseRow);
}

export function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

export interface UsageView {
  tier: Tier;
  usageCount: number;
  usageLimit: number;
  usageLeft: number;
  canUseAI: boolean;
}

export function usageView(tier: Tier, analysesUsed: number): UsageView {
  const limit = ANALYSIS_LIMITS[tier];
  return {
    tier,
    usageCount: analysesUsed,
    usageLimit: limit,
    usageLeft: limit === -1 ? -1 : Math.max(0, limit - analysesUsed),
    canUseAI: limit === -1 || analysesUsed < limit,
  };
}

export async function readAnalysesUsed(licenseId: string, month: string): Promise<number> {
  const { data } = await db()
    .from("license_usage")
    .select("listings_count")
    .eq("license_id", licenseId)
    .eq("month_year", month)
    .maybeSingle();
  return data?.listings_count ?? 0;
}

export type UsageKind = "analysis" | "generation";

/** Reserveert atomisch 1 gebruik. success = false als de limiet al bereikt is. */
export async function reserveUsage(
  licenseId: string,
  month: string,
  kind: UsageKind,
  limit: number,
): Promise<{ success: boolean; count: number } | null> {
  const { data, error } = await db()
    .rpc("reserve_usage", { p_license_id: licenseId, p_month_year: month, p_kind: kind, p_limit: limit })
    .single();
  if (error || !data) {
    console.error("reserve_usage mislukt:", error?.message);
    return null;
  }
  const row = data as { success: boolean; new_count: number | null };
  return { success: row.success, count: row.new_count ?? 0 };
}

/** Geeft een gereserveerd gebruik terug (bij een mislukte AI-aanroep). */
export async function releaseUsage(licenseId: string, month: string, kind: UsageKind): Promise<void> {
  const { error } = await db().rpc("release_usage", { p_license_id: licenseId, p_month_year: month, p_kind: kind });
  if (error) console.error("release_usage mislukt:", error.message);
}

// ---------------------------------------------------------------------------------------------
// Opnieuw analyseren met precies dezelfde foto's binnen 10 minuten telt niet mee (max. 3 keer per set).
const REPEAT_WINDOW_MS = 10 * 60 * 1000;
const MAX_FREE_REPEATS = 3;

export async function photosHash(photos: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(photos.join("|"));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Eist één gratis herhaling op als deze set foto's in de laatste 10 minuten al is meegeteld en er nog
 * herhalingen over zijn. De database telt zelf op, in één stap en vóór de AI-aanroep (claim_free_repeat):
 * ook bij veel gelijktijdige verzoeken zijn er nooit meer dan MAX_FREE_REPEATS gratis.
 * Bij een fout: false, dan telt de scan gewoon mee.
 */
export async function claimFreeRepeat(licenseId: string, hash: string): Promise<boolean> {
  const { data, error } = await db().rpc("claim_free_repeat", {
    p_license_id: licenseId,
    p_photos_hash: hash,
    p_window_seconds: REPEAT_WINDOW_MS / 1000,
    p_max_repeats: MAX_FREE_REPEATS,
  });
  if (error) {
    console.error("claim_free_repeat mislukt:", error.message);
    return false;
  }
  return data === true;
}

/** Na een meegetelde scan: start een nieuw venster van 10 minuten voor gratis herhalingen met dezelfde foto's. */
export async function rememberScan(licenseId: string, hash: string): Promise<void> {
  const table = db().from("analysis_repeats");
  await table.upsert({ license_id: licenseId, photos_hash: hash, created_at: new Date().toISOString(), repeats: 0 }, { onConflict: "license_id,photos_hash" });
  // Oude rijen van deze licentie opruimen (houdt de tabel klein)
  await db().from("analysis_repeats").delete().eq("license_id", licenseId).lt("created_at", new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
}
