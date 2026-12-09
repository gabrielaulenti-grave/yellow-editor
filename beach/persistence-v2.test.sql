-- Disposable PostgreSQL fixture ONLY. This is never a production migration.
create schema beach_private;
create table beach_private.config(id boolean primary key,token text not null);
insert into beach_private.config values(true,'fixture-only');
create table public.beach_checkpoints(id text primary key,version int,rom_id text,total bigint,training jsonb,updated_at timestamptz default now());
create table public.beach_generations(rom_id text,generation int,summary jsonb,runs jsonb,primary key(rom_id,generation));
create table beach_private.replay_evidence(rom_id text,generation int,run bigint,score int,record jsonb,primary key(rom_id,run));
insert into public.beach_checkpoints values('main',1,'fixture',48,'{"total":48,"generation":2}',now());
insert into beach_private.replay_evidence values('fixture',1,1,100,'{"replay":{"format":"binjgb-savestate-inputs-v1","snapshotSha256":"ref","romBuildId":"build"}}');
\ir persistence-v2.sql
do $test$
declare clean jsonb; payload jsonb; bad jsonb; saved jsonb;
begin
 clean:='{"total":96,"generation":3,"pendingGenerations":[]}';
 payload:=clean||jsonb_build_object('__beachCommit',jsonb_build_object('version',2,
   'generations',jsonb_build_array(jsonb_build_object('generation',2,'summary',jsonb_build_object('generation',2,'runs',1),'runs','[{"run":96,"score":200}]'::jsonb)),
   'evidence',jsonb_build_array('{"run":96,"generation":2,"score":200,"replay":{"format":"binjgb-savestate-inputs-v2","romBuildId":"build","frames":8,"snapshotSha256":"hash","state":{"version":2,"encoding":"sparse","referenceSha256":"ref","snapshotSha256":"hash"}}}'::jsonb)));
 begin
   perform public.beach_save('wrong','fixture',1,96,payload);
   raise exception 'invalid token accepted';
 exception when invalid_authorization_specification then null;
 end;
 -- Generation 2 is not below the old checkpoint generation 2, but the
 -- atomic transaction validates it against its successor generation 3.
 if not public.beach_save('fixture-only','fixture',1,96,payload) then raise exception 'first commit failed'; end if;
 if not public.beach_save('fixture-only','fixture',1,96,payload) then raise exception 'lost acknowledgement retry failed'; end if;
 if (select count(*) from public.beach_generations)<>1 or (select count(*) from beach_private.replay_evidence)<>2 then raise exception 'duplicate inserts'; end if;
 saved:=public.beach_load('fixture-only');
 if saved->'training' is distinct from clean or saved->'best_evidence'->>'score' is distinct from '200' or jsonb_array_length(saved->'evidence_runs')<>2 then raise exception 'restore mismatch'; end if;
 -- A conflicting generation must abort the entire transaction.
 bad:=jsonb_set(payload,'{__beachCommit,generations,0,runs,0,score}','300');
 bad:=jsonb_set(bad,'{__beachCommit,evidence,0,run}','95');
 begin
   perform public.beach_save('fixture-only','fixture',1,96,bad);
   raise exception 'conflicting generation accepted';
 exception when invalid_parameter_value then null;
 end;
 if (select count(*) from beach_private.replay_evidence)<>2 then raise exception 'partial transaction survived'; end if;
 if (select training from public.beach_checkpoints where id='main') is distinct from clean then raise exception 'checkpoint mutated on failure'; end if;
 begin
   perform public.beach_save('fixture-only','fixture',1,48,'{"total":48,"generation":2}');
   raise exception 'stale checkpoint accepted';
 exception when invalid_parameter_value then null;
 end;
end $test$;
