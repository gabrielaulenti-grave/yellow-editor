-- DRAFT: apply only after isolated PostgreSQL integration tests pass.
-- Existing token-authenticated RPC signatures are retained; no new public RPC.
-- Legacy writes remain supported until the v2 client has been deployed.
create or replace function public.beach_load(p_token text)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare saved jsonb; rid text; remaining jsonb;
begin
  if p_token is null or not exists(select 1 from beach_private.config where id and token=p_token)
  then raise exception 'Forbidden' using errcode='28000'; end if;
  select rom_id,jsonb_build_object('version',version,'rom_id',rom_id,'training',training)
    into rid,saved from public.beach_checkpoints where id='main';
  if saved is null then return null; end if;
  -- Reconcile the recovery backlog without re-transmitting it. Drop a pending
  -- entry from the returned checkpoint only when both telemetry and all
  -- embedded original evidence already match durable rows exactly.
  select coalesce(jsonb_agg(e order by ord),'[]'::jsonb) into remaining
  from jsonb_array_elements(coalesce(saved->'training'->'pendingGenerations','[]'::jsonb)) with ordinality as q(e,ord)
  where not (
    exists(select 1 from public.beach_generations g where g.rom_id=rid
      and g.generation=(e->>'generation')::integer and g.summary=e->'summary'
      and g.runs=(select jsonb_agg(r-'replay' order by n) from jsonb_array_elements(e->'runs') with ordinality as x(r,n)))
    and not exists(select 1 from jsonb_array_elements(e->'runs') r where r ? 'replay'
      and not exists(select 1 from beach_private.replay_evidence v where v.rom_id=rid and v.run=(r->>'run')::bigint
        and v.generation=(e->>'generation')::integer and v.record=r))
  );
  saved:=jsonb_set(saved,'{training,pendingGenerations}',remaining);
  return saved || jsonb_build_object(
    'reference',(select record||jsonb_build_object('generation',generation,'run',run,'score',score)
      from beach_private.replay_evidence where rom_id=rid and record->'replay'->>'format'='binjgb-savestate-inputs-v1' order by run limit 1),
    'best_evidence',(select record||jsonb_build_object('generation',generation,'run',run,'score',score)
      from beach_private.replay_evidence where rom_id=rid order by score desc,run asc limit 1),
    'evidence_runs',coalesce((select jsonb_agg(run order by run) from beach_private.replay_evidence where rom_id=rid),'[]'::jsonb));
end $$;

create or replace function public.beach_save(p_token text,p_rom_id text,p_version integer,p_total bigint,p_training jsonb)
returns boolean language plpgsql security definer set search_path to '' as $$
declare envelope jsonb; clean jsonb; old_total bigint; old_rom text; old_generation integer;
  g jsonb; r jsonb; gen integer; run_id bigint; score_value integer; refhash text; refbuild text;
begin
  if p_token is null or not exists(select 1 from beach_private.config where id and token=p_token)
  then raise exception 'Forbidden' using errcode='28000'; end if;
  if p_version is distinct from 1 or p_total is null or p_total<0 or p_rom_id is null
    or jsonb_typeof(p_training) is distinct from 'object' or (p_training->>'total')::bigint is distinct from p_total
  then raise exception 'Invalid checkpoint' using errcode='22023'; end if;
  envelope:=p_training->'__beachCommit'; clean:=p_training-'__beachCommit';
  if envelope is not null then
    select total,rom_id,(training->>'generation')::integer into strict old_total,old_rom,old_generation
      from public.beach_checkpoints where id='main' for update;
    if old_rom is distinct from p_rom_id or p_total<old_total
      or (clean->>'generation')::integer is null or (clean->>'generation')::integer<old_generation
      or (envelope->>'version')::integer is distinct from 2
      or jsonb_typeof(envelope->'generations') is distinct from 'array'
      or jsonb_typeof(envelope->'evidence') is distinct from 'array'
      or jsonb_array_length(envelope->'generations')>100 or jsonb_array_length(envelope->'evidence')>100
      or octet_length(clean::text)>600000 or octet_length(envelope::text)>4500000
      or clean->'pendingGenerations' is distinct from '[]'::jsonb
    then raise exception 'Invalid v2 transaction' using errcode='22023'; end if;
    select record->'replay'->>'snapshotSha256',record->'replay'->>'romBuildId'
      into strict refhash,refbuild from beach_private.replay_evidence
      where rom_id=p_rom_id and record->'replay'->>'format'='binjgb-savestate-inputs-v1' order by run limit 1;
    for r in select value from jsonb_array_elements(envelope->'evidence') loop
      gen:=(r->>'generation')::integer; run_id:=(r->>'run')::bigint; score_value:=(r->>'score')::integer;
      if gen is null or gen<1 or gen>(clean->>'generation')::integer or run_id is null or run_id<1 or run_id>p_total
        or score_value is null or score_value not between 0 and 9999
        or r->'replay'->>'format' is distinct from 'binjgb-savestate-inputs-v2'
        or r->'replay'->>'romBuildId' is distinct from refbuild
        or (r->'replay'->>'frames')::integer is null or (r->'replay'->>'frames')::integer not between 1 and 10000
        or (r->'replay'->'state'->>'version')::integer is distinct from 2
        or coalesce(r->'replay'->'state'->>'encoding','') not in ('sparse','sparse-deflate','full-deflate')
        or (r->'replay'->'state'->>'encoding'<>'full-deflate' and r->'replay'->'state'->>'referenceSha256' is distinct from refhash)
        or r->'replay'->'state'->>'snapshotSha256' is distinct from r->'replay'->>'snapshotSha256'
        or octet_length(r::text)>1500000
      then raise exception 'Invalid v2 evidence' using errcode='22023'; end if;
      insert into beach_private.replay_evidence(rom_id,generation,run,score,record)
      values(p_rom_id,gen,run_id,score_value,r) on conflict(rom_id,run) do nothing;
      if not exists(select 1 from beach_private.replay_evidence v where v.rom_id=p_rom_id and v.run=run_id and v.record=r and v.generation=gen and v.score=score_value)
      then raise exception 'Replay conflict' using errcode='22023'; end if;
    end loop;
    for g in select value from jsonb_array_elements(envelope->'generations') loop
      gen:=(g->>'generation')::integer;
      if gen is null or gen<1 or gen>=(clean->>'generation')::integer
        or jsonb_typeof(g->'runs') is distinct from 'array'
        or jsonb_array_length(g->'runs') not between 1 and 48
        or jsonb_typeof(g->'summary') is distinct from 'object'
        or (g->'summary'->>'generation')::integer is distinct from gen
        or (g->'summary'->>'runs')::integer is distinct from jsonb_array_length(g->'runs')
        or octet_length((g->'runs')::text)>90000
        or exists(select 1 from jsonb_array_elements(g->'runs') x where x ? 'replay')
      then raise exception 'Invalid v2 generation' using errcode='22023'; end if;
      insert into public.beach_generations(rom_id,generation,summary,runs)
      values(p_rom_id,gen,g->'summary',g->'runs') on conflict(rom_id,generation) do nothing;
      if not exists(select 1 from public.beach_generations v where v.rom_id=p_rom_id and v.generation=gen and v.summary=g->'summary' and v.runs=g->'runs')
      then raise exception 'Generation conflict' using errcode='22023'; end if;
    end loop;
  end if;
  insert into public.beach_checkpoints(id,version,rom_id,total,training)
    values('main',p_version,p_rom_id,p_total,clean)
    on conflict(id) do update set total=excluded.total,training=excluded.training,updated_at=now()
    where public.beach_checkpoints.total<=excluded.total and public.beach_checkpoints.rom_id=excluded.rom_id;
  if not found then raise exception 'Stale checkpoint or ROM mismatch' using errcode='22023'; end if;
  return true;
end $$;
