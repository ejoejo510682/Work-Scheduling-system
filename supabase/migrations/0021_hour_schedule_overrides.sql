-- 新版排班（時數制）臨時指定：某人某天某段時間做某個崗位，排班先放這段，其他人照規則排在旁邊（Cynthia 2026-12-04：12/8 小玉休假，預備轉正的人控出貨）
create table hour_schedule_overrides (
  id uuid primary key default gen_random_uuid(),
  date date not null,
  pt_id uuid not null references pt_staff(id) on delete cascade,
  position_id uuid not null references positions(id) on delete cascade,
  start_time time not null,
  end_time time not null check (end_time > start_time),
  created_at timestamptz not null default now()
);

alter table hour_schedule_overrides enable row level security;
create policy "後台帳號可讀取" on hour_schedule_overrides for select using (current_admin_role() is not null);
create policy "主管與排班人員可寫入" on hour_schedule_overrides for all using (current_admin_role() in ('主管', '排班人員'));
