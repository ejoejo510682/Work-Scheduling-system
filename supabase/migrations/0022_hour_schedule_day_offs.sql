-- 新版排班（時數制）週六上班正職的補休日：手動指定這週補休哪天，不指定就照系統挑（Cynthia 2026-12-09：12/14 那週王瀞玉改休 12/15）
create table hour_schedule_day_offs (
  id uuid primary key default gen_random_uuid(),
  date date not null,
  pt_id uuid not null references pt_staff(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (pt_id, date)
);

alter table hour_schedule_day_offs enable row level security;
create policy "後台帳號可讀取" on hour_schedule_day_offs for select using (current_admin_role() is not null);
create policy "主管與排班人員可寫入" on hour_schedule_day_offs for all using (current_admin_role() in ('主管', '排班人員'));
