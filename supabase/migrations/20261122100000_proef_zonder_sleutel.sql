-- Voorstel 19: de eerste scans zonder sleutel. Een nieuwe installatie krijgt van de functie start-trial een
-- proefsleutel (tier 'trial'). Begrensd per installatie, per netwerkadres per dag en met een dagplafond.
-- Let op: 'alter type ... add value' mag niet in dezelfde transactie gebruikt worden als de nieuwe waarde;
-- draai dit bestand daarom in twee stappen (eerst deze regel, dan de rest).
alter type public.license_tier add value if not exists 'trial';

alter table public.licenses drop constraint if exists licenses_source_check;
alter table public.licenses add constraint licenses_source_check check (source in ('manual', 'gumroad', 'trial'));

-- Alleen gevuld bij proefsleutels. Beide zijn een HMAC met een servergeheim: de installatiecode en het
-- netwerkadres zelf slaan we niet op.
alter table public.licenses
  add column if not exists install_hash text,
  add column if not exists ip_hash text;
create unique index if not exists licenses_trial_install_idx on public.licenses (install_hash) where source = 'trial';
create index if not exists licenses_trial_recent_idx on public.licenses (created_at) where source = 'trial';

-- Uit tot Tomy ja zegt: enabled = false. Aanzetten is één update, zonder nieuwe versie.
insert into public.app_settings (key, value)
values ('trial', '{"enabled": false, "days": 14, "per_ip_per_day": 3, "per_day": 200}'::jsonb)
on conflict (key) do nothing;

-- Aantal scans en teksten van de proef (naast de bestaande tiers).
update public.app_settings
set value = jsonb_set(jsonb_set(value, '{analysis,trial}', '2'::jsonb), '{generation,trial}', '10'::jsonb)
where key = 'tier_limits';

-- Proefsleutels opruimen: 60 dagen na afloop weg (met hun gebruikstellers, als die aan de sleutel hangen).
-- delete from public.licenses where source = 'trial' and expires_at < now() - interval '60 days';
