-- Empty staging only. Never discard an existing import or original.
begin;
do $$ begin
 if exists(select 1 from public.cfr_imports) or exists(select 1 from public.cfr_workspaces)
 or exists(select 1 from storage.objects where bucket_id='cfr-originals') then
 raise exception 'Refusing rollback with pilot data'; end if;
end $$;
drop policy cfr_download on storage.objects;
drop policy cfr_upload on storage.objects;
drop policy cfr_delete on storage.objects;
-- Retain the empty private bucket. Bucket deletion requires the Storage API.
drop function public.cfr_begin, public.cfr_finish, public.cfr_remove;
drop table public.cfr_lines,public.cfr_imports,public.cfr_members,public.cfr_workspaces;
notify pgrst,'reload schema';
commit;
