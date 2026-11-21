-- Bundel "Vinted Verkoopstarter + 1 maand Starter": een eenmalige aankoop op Gumroad met een eigen licentiesleutel.
-- access_days: zoveel dagen na de aankoop geldt de tier van het product (default_tier).
-- tier_after: de tier daarna. Leeg = de sleutel vervalt helemaal.
alter table public.gumroad_products
  add column if not exists access_days integer check (access_days is null or access_days > 0),
  add column if not exists tier_after public.license_tier;

comment on column public.gumroad_products.access_days is 'Vaste looptijd in dagen vanaf de aankoop (eenmalige producten). Leeg = geen vaste looptijd (abonnement).';
comment on column public.gumroad_products.tier_after is 'Tier na afloop van access_days. Leeg = sleutel vervalt.';

-- Het product zelf komt erbij op de dag dat de COO het in Gumroad heeft aangemaakt (product_id uit Gumroad):
-- insert into public.gumroad_products (product_id, name, default_tier, variant_tiers, access_days, tier_after)
-- values ('<product_id>', 'Vinted Verkoopstarter + 1 maand Starter', 'starter', '[]'::jsonb, 30, 'free');
