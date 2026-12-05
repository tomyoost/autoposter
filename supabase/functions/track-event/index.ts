import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const VALID_EVENTS = [
  'extension_installed',
  'extension_opened',
  'photos_uploaded',
  'ai_analysis_started',
  'ai_analysis_completed',
  'ai_analysis_failed',
  'listing_generated',
  'listing_copied',
  'platform_selected',
  'template_used',
  'upgrade_clicked',
  'upgrade_completed',
  'limit_reached',
  'settings_opened',
  'feedback_clicked',
  'onboarding_completed',
  'onboarding_skipped',
  'error_occurred',
  'paste_completed',
  'license_activated',
  // 1.2.8: starten zonder sleutel en de knop naar de gratis sleutel
  'trial_started',
  'free_key_clicked',
];

const MAX_BODY_BYTES = 10 * 1024;
const MAX_METADATA_CHARS = 2000;
const VALID_TIERS = ['trial', 'free', 'starter', 'pro'];

/** Leest de body met een harde grens, ook als er geen Content-Length is meegestuurd. */
async function readBody(req: Request): Promise<unknown | null> {
  if (Number(req.headers.get('content-length') || '0') > MAX_BODY_BYTES) return null;
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

const shortText = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null;

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  try {
    const body = await readBody(req).catch(() => undefined);
    if (body === null) {
      return new Response(JSON.stringify({ error: 'Too large' }), {
        status: 413, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return new Response(JSON.stringify({ error: 'Invalid body' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
    const { event, license_key, tier, platform, metadata } = body as Record<string, unknown>;

    if (typeof event !== 'string' || !VALID_EVENTS.includes(event)) {
      return new Response(JSON.stringify({ error: 'Invalid event' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Hash license key for privacy (we don't store raw keys)
    let keyHash: string | null = null;
    if (typeof license_key === 'string' && license_key.length > 0 && license_key.length <= 80) {
      const encoder = new TextEncoder();
      const data = encoder.encode(license_key);
      const hashBuffer = await crypto.subtle.digest('SHA-256', data);
      keyHash = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    const { error } = await supabase.from('analytics_events').insert({
      event_name: event,
      license_key_hash: keyHash,
      tier: typeof tier === 'string' && VALID_TIERS.includes(tier) ? tier : null,
      platform: shortText(platform, 40),
      // Alleen een gewoon object, en niet groter dan wat de extensie ooit stuurt (grootste tot nu toe: ±200 tekens)
      metadata: metadata && typeof metadata === 'object' && !Array.isArray(metadata) && JSON.stringify(metadata).length <= MAX_METADATA_CHARS
        ? metadata
        : {},
    });

    if (error) {
      console.error('Insert error:', error);
      throw error;
    }

    return new Response(JSON.stringify({ success: true }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  } catch (err) {
    console.error('Track event error:', err);
    return new Response(JSON.stringify({ error: 'Failed' }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
});
