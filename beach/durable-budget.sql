-- Install only with the tested persistence-v2 release.
-- The quota ledger is private and never grants table access to API roles.
create table if not exists beach_private.upload_budget (
  day date primary key,
  reserved_bytes bigint not null check(reserved_bytes between 0 and 80000000)
);
alter table beach_private.upload_budget enable row level security;
revoke all on beach_private.upload_budget from public,anon,authenticated;

-- Existing server-only scoped token, not a public user credential.
create or replace function public.beach_budget_lease(p_token text,p_bytes integer)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare d date:=(pg_catalog.clock_timestamp() at time zone 'UTC')::date;
  reserved bigint; granted integer;
begin
  if p_token is null or not exists(select 1 from beach_private.config where id and token=p_token)
  then raise exception 'Forbidden' using errcode='28000'; end if;
  if p_bytes is null or p_bytes<1 or p_bytes>7000000
  then raise exception 'Invalid budget request' using errcode='22023'; end if;
  insert into beach_private.upload_budget(day,reserved_bytes) values(d,0)
    on conflict(day) do nothing;
  select reserved_bytes into strict reserved from beach_private.upload_budget where day=d for update;
  granted:=least(p_bytes,80000000-reserved)::integer;
  if granted>0 then
    update beach_private.upload_budget set reserved_bytes=reserved+granted where day=d;
  end if;
  return jsonb_build_object('day',d::text,'bytes',granted);
end $$;
revoke all on function public.beach_budget_lease(text,integer) from public,anon,authenticated;
grant execute on function public.beach_budget_lease(text,integer) to anon;
