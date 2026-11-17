-- Gratis herhaalscan in één stap opeisen (CTO, 2026-11-17).
--
-- Was: de server las eerst "hoeveel gratis herhalingen zijn er al" en schreef pas ná de AI-aanroep +1 terug.
-- Wie tientallen verzoeken tegelijk stuurde met dezelfde foto's, kreeg ze daardoor allemaal gratis,
-- want ze lazen allemaal dezelfde oude stand. Nu telt de database zelf op, één verzoek tegelijk,
-- vóórdat de AI wordt aangeroepen: nooit meer dan p_max_repeats gratis herhalingen per meegetelde scan.

create or replace function public.claim_free_repeat(
  p_license_id uuid,
  p_photos_hash text,
  p_window_seconds integer,
  p_max_repeats integer
) returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.analysis_repeats
     set repeats = repeats + 1
   where license_id = p_license_id
     and photos_hash = p_photos_hash
     and created_at > now() - make_interval(secs => p_window_seconds)
     and repeats < p_max_repeats;
  return found;
end;
$$;

-- Alleen de server mag deze functie aanroepen
revoke all on function public.claim_free_repeat(uuid, text, integer, integer) from public, anon, authenticated;
grant execute on function public.claim_free_repeat(uuid, text, integer, integer) to service_role;
