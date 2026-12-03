-- Handmatige sleutels met een vaste looptijd (gratis maand Pro voor makers).
-- access_days: zoveel dagen na het EERSTE gebruik geldt de tier van de sleutel.
-- tier_after: de tier daarna. Leeg = de sleutel verloopt.
-- first_used_at: moment van het eerste gebruik (zo meten we wie zijn sleutel heeft geactiveerd).
-- Draai dit vóór het uitrollen van de functies: license.ts leest deze kolommen.
alter table public.licenses
  add column if not exists access_days integer check (access_days is null or access_days > 0),
  add column if not exists tier_after public.license_tier,
  add column if not exists first_used_at timestamptz,
  -- total_cap: hoogste aantal scans in totaal zolang de looptijd loopt (niet per kalendermaand). Leeg = maandgrens van de tier.
  add column if not exists total_cap integer check (total_cap is null or total_cap > 0),
  -- batch: reeks waar de sleutel bij hoort; alle sleutels van een reeks delen één gezamenlijke grens.
  add column if not exists batch text;
create index if not exists licenses_batch_idx on public.licenses (batch) where batch is not null;

-- Alle scans van een reeks bij elkaar (ook van sleutels die inmiddels Gratis zijn geworden).
create or replace function public.capped_scans_total(p_batch text) returns integer
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(u.listings_count), 0)::integer
    from public.license_usage u
    join public.licenses l on l.id = u.license_id
   where l.batch = p_batch;
$$;
revoke all on function public.capped_scans_total(text) from public, anon, authenticated;
grant execute on function public.capped_scans_total(text) to service_role;

-- Gezamenlijke grens per reeks, in scans. Makers december 2026: 5.000 scans = ±€200 bij ±€0,04 per scan.
insert into public.app_settings (key, value) values ('batch_budgets', '{"makers-2026-12": 5000}'::jsonb)
on conflict (key) do nothing;
