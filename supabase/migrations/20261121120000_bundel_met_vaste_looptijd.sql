-- Bundel "Vinted Verkoopstarter + 1 maand Starter": een eenmalige aankoop op Gumroad met een eigen licentiesleutel.
-- access_days: zoveel dagen na de aankoop geldt de tier van het product (default_tier).
-- tier_after: de tier daarna. Leeg = de sleutel vervalt helemaal.
-- once_per_buyer: de looptijd geldt één keer per koper; een latere aankoop krijgt meteen tier_after.
alter table public.gumroad_products
  add column if not exists access_days integer check (access_days is null or access_days > 0),
  add column if not exists tier_after public.license_tier,
  add column if not exists once_per_buyer boolean not null default false;

comment on column public.gumroad_products.access_days is 'Vaste looptijd in dagen vanaf de aankoop (eenmalige producten). Leeg = geen vaste looptijd (abonnement).';
comment on column public.gumroad_products.tier_after is 'Tier na afloop van access_days. Leeg = sleutel vervalt.';
comment on column public.gumroad_products.once_per_buyer is 'Looptijd één keer per koper (herkend aan een code van het e-mailadres, niet het adres zelf).';

-- Alleen gevuld bij producten met een vaste looptijd.
-- buyer_hash = HMAC-SHA-256 van het e-mailadres van de koper met een servergeheim; het adres zelf slaan we niet op.
alter table public.licenses
  add column if not exists purchased_at timestamptz,
  add column if not exists buyer_hash text;
create index if not exists licenses_buyer_hash_idx on public.licenses (buyer_hash) where buyer_hash is not null;

-- Het product zelf komt erbij op de dag dat de COO het in Gumroad heeft aangemaakt (product_id uit Gumroad):
-- insert into public.gumroad_products (product_id, name, default_tier, variant_tiers, access_days, tier_after, once_per_buyer)
-- values ('<product_id>', 'Vinted Verkoopstarter + 1 maand Starter', 'starter', '[]'::jsonb, 30, 'free', true);
