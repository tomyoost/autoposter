-- Handmatige sleutels met een vaste looptijd (gratis maand Pro voor makers).
-- access_days: zoveel dagen na het EERSTE gebruik geldt de tier van de sleutel.
-- tier_after: de tier daarna. Leeg = de sleutel verloopt.
-- first_used_at: moment van het eerste gebruik (zo meten we wie zijn sleutel heeft geactiveerd).
-- Draai dit vóór het uitrollen van de functies: license.ts leest deze kolommen.
alter table public.licenses
  add column if not exists access_days integer check (access_days is null or access_days > 0),
  add column if not exists tier_after public.license_tier,
  add column if not exists first_used_at timestamptz;
