-- Cancellation migration; retains existing authenticated application workflows.
begin;
alter table public.requests add column if not exists cancelled_at timestamptz,
  add column if not exists cancelled_by uuid,
  add column if not exists cancellation_reason text;
create or replace function public.talento_cancel_request(p_id uuid, p_reason text default null)
returns text language plpgsql security invoker set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception 'Akses ditolak'; end if;
  if char_length(coalesce(p_reason,'')) > 500 then raise exception 'Alasan maksimal 500 karakter'; end if;
  update public.requests set status='Dibatalkan', cancelled_at=now(), cancelled_by=actor,
    cancellation_reason=nullif(btrim(p_reason),'')
  where id=p_id and user_id=actor and status='Pending';
  if not found then raise exception 'Pengajuan tidak ditemukan atau sudah diproses'; end if;
  return 'Dibatalkan';
end;
$$;
revoke all on function public.talento_cancel_request(uuid,text) from public, anon;
grant execute on function public.talento_cancel_request(uuid,text) to authenticated;
-- Guard cancellation even if an existing permissive RLS policy allows direct updates.
create or replace function public.talento_guard_cancellation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if old.status='Dibatalkan' then
    if new is distinct from old then raise exception 'Pengajuan yang dibatalkan tidak dapat diubah'; end if;
  elsif new.status='Dibatalkan' then
    if old.status is distinct from 'Pending' or auth.uid() is distinct from old.user_id
      or new.user_id is distinct from old.user_id then raise exception 'Pembatalan tidak diizinkan'; end if;
    if (to_jsonb(new)-array['status','cancelled_at','cancelled_by','cancellation_reason'])
      is distinct from (to_jsonb(old)-array['status','cancelled_at','cancelled_by','cancellation_reason'])
      then raise exception 'Data pengajuan tidak dapat diubah saat pembatalan'; end if;
    if char_length(coalesce(new.cancellation_reason,''))>500 then raise exception 'Alasan maksimal 500 karakter'; end if;
    new.cancelled_at := now(); new.cancelled_by := auth.uid();
  elsif new.cancelled_at is distinct from old.cancelled_at or new.cancelled_by is distinct from old.cancelled_by
    or new.cancellation_reason is distinct from old.cancellation_reason then raise exception 'Metadata pembatalan tidak valid';
  end if;
  return new;
end;
$$;
drop trigger if exists talento_guard_cancellation on public.requests;
create trigger talento_guard_cancellation before update on public.requests for each row execute function public.talento_guard_cancellation();
-- Prevent anonymous access and fabricated cancelled rows; retain existing authenticated admin deletion workflow.
revoke all on public.requests from anon;
revoke truncate, trigger on public.requests from authenticated;
create or replace function public.talento_guard_cancel_insert()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status='Dibatalkan' or new.cancelled_at is not null or new.cancelled_by is not null or new.cancellation_reason is not null then
    raise exception 'Pembatalan hanya melalui pengajuan yang sudah tercatat';
  end if;
  return new;
end;
$$;
drop trigger if exists talento_guard_cancel_insert on public.requests;
create trigger talento_guard_cancel_insert before insert on public.requests for each row execute function public.talento_guard_cancel_insert();
commit;
