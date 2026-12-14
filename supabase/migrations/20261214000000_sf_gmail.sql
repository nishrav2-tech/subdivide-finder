-- Subdivide Finder: send email from the dashboard through Gmail (Dec 14, 2026).
-- Jay (role owner) decides who may send. Nobody else can send by default.
--   can_send          : may press Send now; the email goes out from the owner's connected Gmail
--   can_use_own_gmail : may also connect their own Gmail and pick it as the sender
-- Gmail refresh tokens live only in sf_gmail_accounts, which has RLS on and no policies,
-- so only the sf-gmail Edge Function (service role) can read them.

alter table public.sf_members add column if not exists role text not null default 'member';
alter table public.sf_members add column if not exists can_send boolean not null default false;
alter table public.sf_members add column if not exists can_use_own_gmail boolean not null default false;
alter table public.sf_members add column if not exists updated_at timestamptz;
alter table public.sf_members add column if not exists updated_by text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'sf_members_role_check') then
    alter table public.sf_members add constraint sf_members_role_check check (role in ('owner', 'member'));
  end if;
end $$;

update public.sf_members set role = 'owner', can_send = true
where lower(email) in ('jay@utopiancapitalinvest.com', 'jayrav70@gmail.com');

create or replace function public.sf_is_owner()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.sf_members
    where lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')) and role = 'owner'
  );
$$;
revoke all on function public.sf_is_owner() from public;
grant execute on function public.sf_is_owner() to authenticated;

-- Only an owner can add people or change permissions. Owners can't be demoted or removed from the page.
drop policy if exists "sf owner insert" on public.sf_members;
create policy "sf owner insert" on public.sf_members for insert to authenticated
  with check (public.sf_is_owner() and role = 'member');
drop policy if exists "sf owner update" on public.sf_members;
create policy "sf owner update" on public.sf_members for update to authenticated
  using (public.sf_is_owner() and role = 'member') with check (public.sf_is_owner() and role = 'member');
drop policy if exists "sf owner delete" on public.sf_members;
create policy "sf owner delete" on public.sf_members for delete to authenticated
  using (public.sf_is_owner() and role = 'member');

create or replace function public.sf_members_stamp()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.email := lower(trim(new.email));
  new.updated_at := now();
  new.updated_by := coalesce(auth.jwt() ->> 'email', new.updated_by);
  return new;
end $$;
drop trigger if exists sf_members_stamp on public.sf_members;
create trigger sf_members_stamp before insert or update on public.sf_members
  for each row execute function public.sf_members_stamp();

-- Connected Gmail accounts (service role only).
create table if not exists public.sf_gmail_accounts (
  email text primary key,
  kind text not null check (kind in ('owner', 'own')),
  member_email text not null,
  refresh_token text not null,
  scopes text,
  connected_at timestamptz not null default now()
);
alter table public.sf_gmail_accounts enable row level security;
revoke all on public.sf_gmail_accounts from anon, authenticated;

-- One-time OAuth state values (service role only).
create table if not exists public.sf_gmail_oauth (
  state text primary key,
  member_email text not null,
  kind text not null check (kind in ('owner', 'own')),
  return_to text,
  created_at timestamptz not null default now()
);
alter table public.sf_gmail_oauth enable row level security;
revoke all on public.sf_gmail_oauth from anon, authenticated;

alter table public.sf_gmail_accounts add column if not exists display_name text;

-- Send-once guard used by sf-gmail: only a draft or approved email can be claimed, and only once.
create or replace function public.sf_claim_idea(p_id text, p_by text)
returns table (doc jsonb) language sql security definer set search_path = public as $$
  update public.sf_ideas set doc = sf_ideas.doc || jsonb_build_object('state', 'sending', 'prevState', sf_ideas.doc->>'state', 'sendingBy', p_by, 'sendingAt', now())
  where id = p_id and sf_ideas.doc->>'state' in ('draft', 'approved')
  returning sf_ideas.doc;
$$;
create or replace function public.sf_release_idea(p_id text, p_state text, p_error text)
returns void language sql security definer set search_path = public as $$
  update public.sf_ideas set doc = (sf_ideas.doc - 'sendingBy' - 'sendingAt' - 'prevState') || jsonb_build_object('state', p_state, 'sendError', p_error, 'sendErrorAt', now())
  where id = p_id and sf_ideas.doc->>'state' = 'sending';
$$;
create or replace function public.sf_mark_contacting(p_id text)
returns void language sql security definer set search_path = public as $$
  update public.sf_deals set doc = sf_deals.doc || '{"stage":"contacting"}'::jsonb
  where id = p_id and sf_deals.doc->>'stage' = 'new' and coalesce(sf_deals.doc->>'col', '') = '';
$$;
revoke all on function public.sf_claim_idea(text, text) from public, anon, authenticated;
revoke all on function public.sf_release_idea(text, text, text) from public, anon, authenticated;
revoke all on function public.sf_mark_contacting(text) from public, anon, authenticated;
grant execute on function public.sf_claim_idea(text, text) to service_role;
grant execute on function public.sf_release_idea(text, text, text) to service_role;
grant execute on function public.sf_mark_contacting(text) to service_role;
