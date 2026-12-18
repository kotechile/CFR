-- Only after exporting any permitted records. Refuse to drop saved investigations.
begin;
lock table public.cfr_cases in access exclusive mode;
do $$ begin
 if exists(select 1 from public.cfr_cases) then raise exception 'Saved evidence exists'; end if;
end $$;
select cron.unschedule('cfr-expire-synthetic-evidence');
drop function public.cfr_lessons,public.cfr_review,public.cfr_freeze;
drop table public.cfr_reviews,public.cfr_cases;
notify pgrst,'reload schema';
commit;
