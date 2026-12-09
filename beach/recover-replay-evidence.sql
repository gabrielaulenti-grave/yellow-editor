-- Recovery is additive. Original checkpoint remains untouched.
create table if not exists beach_private.replay_evidence (
  rom_id text not null,
  generation integer not null check (generation > 0),
  run bigint not null check (run > 0),
  score integer not null,
  record jsonb not null check (jsonb_typeof(record) = 'object'),
  primary key (rom_id, run)
);
alter table beach_private.replay_evidence enable row level security;
revoke all on beach_private.replay_evidence from public, anon, authenticated;
do $recover$
declare c record; e jsonb; r jsonb; cleaned jsonb; g integer;
begin
  select rom_id,training into strict c from public.beach_checkpoints where id='main' for update;
  for e in select value from jsonb_array_elements(coalesce(c.training->'pendingGenerations','[]'::jsonb)) loop
    g := (e->>'generation')::integer;
    for r in select value from jsonb_array_elements(e->'runs') loop
      if r ? 'replay' then
        insert into beach_private.replay_evidence(rom_id,generation,run,score,record)
        values(c.rom_id,g,(r->>'run')::bigint,(r->>'score')::integer,r)
        on conflict (rom_id,run) do nothing;
        if not exists(select 1 from beach_private.replay_evidence v where v.rom_id=c.rom_id and v.run=(r->>'run')::bigint and v.record=r and v.generation=g)
        then raise exception 'Replay evidence conflict'; end if;
      end if;
    end loop;
    select jsonb_agg(value-'replay' order by ord) into cleaned from jsonb_array_elements(e->'runs') with ordinality as x(value,ord);
    if g<1 or g >= (c.training->>'generation')::integer
      or jsonb_array_length(cleaned) not between 1 and 48
      or (e->'summary'->>'generation')::integer is distinct from g
      or (e->'summary'->>'runs')::integer is distinct from jsonb_array_length(cleaned)
      or octet_length(cleaned::text)>90000
    then raise exception 'Invalid recovered generation %',g; end if;
    insert into public.beach_generations(rom_id,generation,summary,runs)
    values(c.rom_id,g,e->'summary',cleaned) on conflict(rom_id,generation) do nothing;
    if not exists(select 1 from public.beach_generations a where a.rom_id=c.rom_id and a.generation=g and a.summary=e->'summary' and a.runs=cleaned)
    then raise exception 'Generation archive conflict %',g; end if;
  end loop;
end $recover$;
