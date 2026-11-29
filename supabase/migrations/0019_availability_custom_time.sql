-- 可上班範圍「自己填時間」：例如 10:30-11:30，只給新版排班（時數制）用（Cynthia 2026-11-29）
-- range 照時間自動填成全天／只上午／只下午，舊版排班照舊只看 range
alter table pt_daily_availability
  add column start_time time,
  add column end_time time,
  add constraint availability_custom_time check (
    (start_time is null and end_time is null) or (start_time < end_time and range <> '全天休假')
  );

-- 員工自己重新填寫時只送 range：range 變了、時間沒跟著送，就把後台填的時間清掉，免得留著舊時間
create or replace function set_availability_filled_by() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.range <> old.range
     and new.start_time is not distinct from old.start_time and new.end_time is not distinct from old.end_time then
    new.start_time := null;
    new.end_time := null;
  end if;
  if tg_op = 'UPDATE' and new.range = old.range
     and new.start_time is not distinct from old.start_time and new.end_time is not distinct from old.end_time
     and old.filled_by is not null then
    new.filled_by := old.filled_by;
  elsif auth.uid() is not null then
    new.filled_by := coalesce((select name from admin_users where id = auth.uid()), '後台');
  end if;
  return new;
end;
$$;
