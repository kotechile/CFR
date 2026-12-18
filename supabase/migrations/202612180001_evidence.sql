begin;
-- Access is inherited from a complete import through its existing RLS policy.
create table public.cfr_cases (
 id uuid primary key default gen_random_uuid(),
 import_id uuid not null,
 order_id text not null, line_id text not null,
 foreign key(import_id,order_id,line_id) references public.cfr_lines on delete cascade,
 token text not null check(token ~ '^[0-9a-f]{64}$'),
 packet text not null check(octet_length(packet) between 1 and 2097152),
 hash text not null,
 created_at timestamptz not null default now(),
 expires_at timestamptz not null default (now()+interval '30 days'),
 created_by uuid not null default auth.uid(),
 unique(import_id,token)
);
create table public.cfr_reviews (
 case_id uuid not null references public.cfr_cases on delete cascade,
 version int not null check(version between 1 and 100),
 kind text not null check(kind in ('Check','Correction','Counterexample')),
 note text not null check(length(btrim(note)) between 1 and 500),
 citation int not null check(citation>=0),
 reviewer uuid not null default auth.uid(),
 created_at timestamptz not null default now(),
 primary key(case_id,version)
);
alter table public.cfr_cases enable row level security;
alter table public.cfr_reviews enable row level security;
revoke all on public.cfr_cases, public.cfr_reviews from public,anon,authenticated;
grant select,delete on public.cfr_cases to authenticated;
grant select on public.cfr_reviews to authenticated;
create policy case_access on public.cfr_cases for all to authenticated
 using(expires_at>now() and import_id in (select id from public.cfr_imports where status='complete'));
create policy review_access on public.cfr_reviews for select to authenticated
 using(case_id in (select id from public.cfr_cases));
create function public.cfr_freeze(iid uuid,oid text,lid text,fingerprint text,body text)
returns uuid language plpgsql security definer set search_path='' as $$
declare cid uuid;
begin
 perform 1 from public.cfr_imports i join public.cfr_members m on m.tenant=i.tenant
 where i.id=iid and i.status='complete' and m.member=auth.uid() for share;
 if not found then raise insufficient_privilege; end if;
 if body::jsonb #>> '{request,workspace}' is distinct from (select tenant::text from public.cfr_imports where id=iid)
 or body::jsonb #>> '{item,order_id}' is distinct from oid or body::jsonb #>> '{item,line_id}' is distinct from lid
 or body::jsonb #>> '{evidence,getOrderSnapshot,meta,revision}' is distinct from iid::text
 then raise exception 'Invalid evidence'; end if;
 delete from public.cfr_cases where import_id=iid and token=fingerprint and expires_at<=now();
 insert into public.cfr_cases(import_id,order_id,line_id,token,packet,hash)
 values(iid,oid,lid,fingerprint,body,encode(sha256(convert_to(body,'UTF8')),'hex')) on conflict(import_id,token) do nothing;
 select id into strict cid from public.cfr_cases where import_id=iid and token=fingerprint and order_id=oid and line_id=lid;
 return cid;
end $$;
create function public.cfr_review(iid uuid,cid uuid,prev int,k text,msg text,ref int)
returns void language plpgsql security definer set search_path='' as $$
declare n int; c public.cfr_cases;
begin
 perform 1 from public.cfr_imports i join public.cfr_members m on m.tenant=i.tenant
 where i.id=iid and i.status='complete' and m.member=auth.uid() for share;
 if not found then raise insufficient_privilege; end if;
 select * into strict c from public.cfr_cases where import_id=iid and id=cid and expires_at>now() for update;
 select count(*) into n from public.cfr_reviews where case_id=cid;
 if prev is distinct from n or (n=0 and k='Correction') or
 ref>=coalesce(jsonb_array_length(c.packet::jsonb #> '{expected,citations}'),0)
 then raise exception 'Invalid review'; end if;
 insert into public.cfr_reviews(case_id,version,kind,note,citation) values(cid,n+1,k,msg,ref);
end $$;
revoke all on function public.cfr_freeze, public.cfr_review from public,anon;
grant execute on function public.cfr_freeze, public.cfr_review to authenticated;
-- RLS applies to all three tables. Restrict suggestions to this import.
create function public.cfr_lessons(iid uuid,oid text,lid text)
returns table("orderId" text,"lineId" text,review jsonb,evidence text)
language sql stable security invoker set search_path='' as $$
 select c.order_id,c.line_id,
 jsonb_build_object('kind',r.kind,'note',r.note,'version',r.version,'previous',r.version-1,
 'citation',r.citation,'reviewer',r.reviewer,'created',extract(epoch from r.created_at)*1000),
 left(c.packet::jsonb->'expected'->'citations'->r.citation->>'detail',512)
 from public.cfr_lines l join public.cfr_lines other using(import_id,sku,dc)
 join public.cfr_cases c on (c.import_id,c.order_id,c.line_id)=(other.import_id,other.order_id,other.line_id)
 cross join lateral (select * from public.cfr_reviews where case_id=c.id order by version desc limit 1) r
 where l.import_id=iid and l.order_id=oid and l.line_id=lid and (other.order_id,other.line_id)<>(oid,lid)
 order by r.created_at desc limit 3
$$;
revoke all on function public.cfr_lessons from public,anon;
grant execute on function public.cfr_lessons to authenticated;
create index cfr_cases_expiry on public.cfr_cases(expires_at);
create extension if not exists pg_cron;
select cron.schedule('cfr-expire-synthetic-evidence','19 * * * *','delete from public.cfr_cases where expires_at<=now()');
notify pgrst,'reload schema';
commit;
