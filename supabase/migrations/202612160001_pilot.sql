begin;
create table public.cfr_workspaces (
 id uuid primary key default gen_random_uuid(), name text not null
);
create table public.cfr_members (
 tenant uuid references public.cfr_workspaces on delete cascade,
 member uuid references auth.users on delete cascade,
 primary key (tenant,member)
);
create table public.cfr_imports (
 id uuid primary key default gen_random_uuid(),
 tenant uuid not null references public.cfr_workspaces,
 name text not null check(length(name) between 1 and 200),
 digest text not null check(digest ~ '^[a-f0-9]{64}$'),
 version text not null check(version ~ '^v1-[a-f0-9]{64}$'),
 mapping jsonb not null check(jsonb_typeof(mapping)='object'),
 created_at timestamptz not null default now(), created_by uuid not null default auth.uid(),
 status text not null default 'pending' check(status in ('pending','complete','deleting')),
 unique(tenant,digest,version)
);
create table public.cfr_lines (
 import_id uuid references public.cfr_imports on delete cascade,
 order_id text not null check(btrim(order_id)<>''),
 line_id text not null check(btrim(line_id)<>''),
 customer_alias text not null, sku text not null, dc text not null,
 requested_date date not null, unit text not null check(unit='CS'),
 ordered int not null check(ordered>=0), delivered int not null check(delivered>=0),
 open int not null check(open>=0), closed_short int not null check(closed_short>=0),
 check (ordered=delivered::bigint+open+closed_short),
 primary key(import_id,order_id,line_id)
);
alter table public.cfr_workspaces enable row level security;
alter table public.cfr_members enable row level security;
alter table public.cfr_imports enable row level security;
alter table public.cfr_lines enable row level security;
revoke all on public.cfr_workspaces,public.cfr_members,public.cfr_imports,public.cfr_lines from anon,authenticated,public;
grant select on public.cfr_workspaces,public.cfr_members,public.cfr_imports,public.cfr_lines to authenticated;
create policy own_membership on public.cfr_members for select to authenticated using(member=auth.uid());
create policy joined on public.cfr_workspaces for select to authenticated using(id in (select tenant from public.cfr_members));
create policy joined on public.cfr_imports for select to authenticated using(tenant in (select tenant from public.cfr_members));
create policy joined on public.cfr_lines for select to authenticated using(import_id in (select id from public.cfr_imports where status='complete'));

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
 values ('cfr-originals','cfr-originals',false,5242880,array['application/octet-stream'])
 on conflict(id) do nothing;
do $$ begin
 if not exists(select 1 from storage.buckets where id='cfr-originals' and name=id
 and public=false and file_size_limit=5242880 and allowed_mime_types=array['application/octet-stream'])
 or exists(select 1 from storage.objects where bucket_id='cfr-originals') then
 raise exception 'Expected empty private bucket with pilot limits'; end if;
end $$;
create policy cfr_download on storage.objects for select to authenticated using(
 bucket_id='cfr-originals' and name in (select tenant::text||'/'||id::text from public.cfr_imports)
);
create policy cfr_upload on storage.objects for insert to authenticated with check(
 bucket_id='cfr-originals' and name in (select tenant::text||'/'||id::text from public.cfr_imports where status='pending' and created_by=auth.uid())
);
create policy cfr_delete on storage.objects for delete to authenticated using(
 bucket_id='cfr-originals' and name in (select tenant::text||'/'||id::text from public.cfr_imports where status='deleting')
);

-- Writes are restricted to these transactions. Each locks a current membership.
create function public.cfr_begin(t uuid, filename text, sha text, v text, m jsonb)
 returns public.cfr_imports language plpgsql security definer set search_path='' as $$
declare r public.cfr_imports;
begin
 perform 1 from public.cfr_members where tenant=t and member=auth.uid() for share;
 if not found then raise insufficient_privilege; end if;
 insert into public.cfr_imports(tenant,name,digest,version,mapping) values(t,filename,sha,v,m)
 on conflict(tenant,digest,version) do nothing;
 select * into strict r from public.cfr_imports where tenant=t and digest=sha and version=v;
 if r.status='deleting' or (r.status='pending' and r.created_by<>auth.uid()) then raise insufficient_privilege; end if;
 return r;
end $$;

create function public.cfr_finish(t uuid, iid uuid, facts jsonb)
 returns void language plpgsql security definer set search_path='' as $$
declare r public.cfr_imports;
begin
 perform 1 from public.cfr_members where tenant=t and member=auth.uid() for share;
 if not found then raise insufficient_privilege; end if;
 select * into strict r from public.cfr_imports where tenant=t and id=iid for update;
 if r.status='complete' then return; end if;
 if r.status<>'pending' or r.created_by<>auth.uid() or facts is null or jsonb_array_length(facts) not between 1 and 10000
 or not exists (select 1 from storage.objects where bucket_id='cfr-originals' and name=t::text||'/'||iid::text)
 then raise insufficient_privilege; end if;
 insert into public.cfr_lines
 select iid,x.order_id,x.line_id,x.customer_alias,x.sku,x.dc,x.requested_date,x.unit,x.ordered,x.delivered,x.open,x.closed_short
 from jsonb_populate_recordset(null::public.cfr_lines,facts) x;
 update public.cfr_imports set status='complete' where id=iid;
end $$;

-- A failed Storage deletion stays visible and can be retried without releasing facts.
create function public.cfr_remove(t uuid,iid uuid,purge boolean)
 returns void language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.cfr_members where tenant=t and member=auth.uid() for share;
 if not found then raise insufficient_privilege; end if;
 if purge then
  if exists (select 1 from storage.objects where bucket_id='cfr-originals' and name=t::text||'/'||iid::text)
   then raise exception 'Remove original first'; end if;
  delete from public.cfr_imports where id=iid and tenant=t and status='deleting';
 else
  update public.cfr_imports set status='deleting' where id=iid and tenant=t;
 end if;
 if not found then raise insufficient_privilege; end if;
end $$;
revoke all on function public.cfr_begin, public.cfr_finish, public.cfr_remove from public,anon;
grant execute on function public.cfr_begin, public.cfr_finish, public.cfr_remove to authenticated;
notify pgrst,'reload schema';
commit;
