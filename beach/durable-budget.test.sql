-- Isolated PostgreSQL fixture. Run after persistence-v2.test.sql.
create role anon nologin;
create role authenticated nologin;
\ir durable-budget.sql
do $test$
declare d date:=(clock_timestamp() at time zone 'UTC')::date; r jsonb; i int;
begin
  begin
    perform public.beach_budget_lease('wrong',1000);
    raise exception 'incorrect token accepted';
  exception when invalid_authorization_specification then null;
  end;
  begin
    perform public.beach_budget_lease('fixture-only',7000001);
    raise exception 'oversized lease accepted';
  exception when invalid_parameter_value then null;
  end;
  for i in 1..11 loop
    r:=public.beach_budget_lease('fixture-only',7000000);
    if (r->>'bytes')::int<>7000000 or (r->>'day')::date<>d then raise exception 'invalid grant'; end if;
  end loop;
  r:=public.beach_budget_lease('fixture-only',7000000);
  if (r->>'bytes')::int<>3000000 then raise exception 'partial allowance mismatch'; end if;
  r:=public.beach_budget_lease('fixture-only',1);
  if (r->>'bytes')::int<>0 then raise exception 'daily limit not enforced'; end if;
  if (select reserved_bytes from beach_private.upload_budget where day=d)<>80000000 then raise exception 'ledger mismatch'; end if;
  if has_table_privilege('anon','beach_private.upload_budget','select') or has_table_privilege('authenticated','beach_private.upload_budget','select') then raise exception 'quota table exposed'; end if;
  if not has_function_privilege('anon','public.beach_budget_lease(text,integer)','execute') or has_function_privilege('authenticated','public.beach_budget_lease(text,integer)','execute') then raise exception 'unexpected RPC permissions'; end if;
end $test$;
