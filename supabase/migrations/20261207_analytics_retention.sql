-- NOT applied yet (owner applies it before switching the retention job on; see src/lib/analytics/retention.ts).
--
-- analytics_events retention: old anonymous rows are archived to R2 and deleted by the Worker's daily job
-- (cloudflare/analytics-retention.ts). What they still have to answer lives here, one small row per archived browser:
--   first_seen      Traffic's new vs returning and its retention cohorts ("seen before this window?"):
--                   src/lib/admin/traffic/load.ts priorVisitors() asks analytics_prior_visitors();
--   page_path … city  the browser's first row's source, so a learner who signs in later still gets their first touch
--                   (src/lib/admin/learners/detail.ts);
--   last_archived   the newest archived row of that browser (bookkeeping).
-- Server only like the other analytics tables: RLS on, no policies, nothing granted to anon / authenticated.
-- Safe to run more than once.

create table if not exists public.analytics_visitor_first_seen (
  visitor_id text primary key,
  first_seen timestamptz not null,
  last_archived timestamptz not null,
  page_path text,
  referrer text,
  referrer_domain text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  user_agent text,
  device_type text,
  country text,
  city text
);

alter table public.analytics_visitor_first_seen enable row level security;
revoke all on table public.analytics_visitor_first_seen from anon, authenticated;

-- Merge a batch from the job: the earliest first_seen (with its source fields) and the latest last_archived win, so
-- running the same batch twice (a run stopped before its delete) changes nothing. Returns the rows written.
create or replace function public.analytics_merge_first_seen(p jsonb)
returns integer
language sql
as $$
  with up as (
    insert into public.analytics_visitor_first_seen as t
      (visitor_id, first_seen, last_archived, page_path, referrer, referrer_domain, utm_source, utm_medium, utm_campaign, user_agent, device_type, country, city)
    select x.visitor_id, x.first_seen, x.last_archived, x.page_path, x.referrer, x.referrer_domain, x.utm_source, x.utm_medium, x.utm_campaign, x.user_agent, x.device_type, x.country, x.city
    from jsonb_to_recordset(p) as x(
      visitor_id text, first_seen timestamptz, last_archived timestamptz, page_path text, referrer text, referrer_domain text,
      utm_source text, utm_medium text, utm_campaign text, user_agent text, device_type text, country text, city text
    )
    where x.visitor_id is not null and x.first_seen is not null
    on conflict (visitor_id) do update set
      first_seen = least(t.first_seen, excluded.first_seen),
      last_archived = greatest(t.last_archived, excluded.last_archived),
      page_path = case when excluded.first_seen < t.first_seen then excluded.page_path else t.page_path end,
      referrer = case when excluded.first_seen < t.first_seen then excluded.referrer else t.referrer end,
      referrer_domain = case when excluded.first_seen < t.first_seen then excluded.referrer_domain else t.referrer_domain end,
      utm_source = case when excluded.first_seen < t.first_seen then excluded.utm_source else t.utm_source end,
      utm_medium = case when excluded.first_seen < t.first_seen then excluded.utm_medium else t.utm_medium end,
      utm_campaign = case when excluded.first_seen < t.first_seen then excluded.utm_campaign else t.utm_campaign end,
      user_agent = case when excluded.first_seen < t.first_seen then excluded.user_agent else t.user_agent end,
      device_type = case when excluded.first_seen < t.first_seen then excluded.device_type else t.device_type end,
      country = case when excluded.first_seen < t.first_seen then excluded.country else t.country end,
      city = case when excluded.first_seen < t.first_seen then excluded.city else t.city end
    returning 1
  )
  select count(*)::integer from up
$$;

-- Which of `ids` were first seen (in archived rows) before `before`: one round trip for a whole window's visitors.
create or replace function public.analytics_prior_visitors(ids text[], before timestamptz)
returns setof text
language sql
stable
as $$
  select visitor_id from public.analytics_visitor_first_seen where visitor_id = any(ids) and first_seen < before
$$;

revoke execute on function public.analytics_merge_first_seen(jsonb) from public, anon, authenticated;
revoke execute on function public.analytics_prior_visitors(text[], timestamptz) from public, anon, authenticated;
grant execute on function public.analytics_merge_first_seen(jsonb) to service_role;
grant execute on function public.analytics_prior_visitors(text[], timestamptz) to service_role;
grant all on table public.analytics_visitor_first_seen to service_role;
