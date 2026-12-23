-- 新版排班：一月交接安排（Cynthia 2026-12-23：許庭瑄 3 月底離職，王瀞玉學內勤、李睿懷拉滿準備 2 月轉正、帶阿信做箱出貨）
-- shipping_lead：出貨帶班的人，有人勾就只算勾的人（沒人勾照舊：正職或 B組 PT）
-- daily_min_hours / daily_max_hours：PT 單獨設每天最少、最多幾小時（空白＝3～6 小時）
-- learn_position_id / learn_from / learn_to / learn_half：正職學新崗位，期間每個平日排半天學（空白＝上午優先）
alter table pt_staff
  add column shipping_lead boolean not null default false,
  add column daily_min_hours numeric(3,1) check (daily_min_hours between 3 and 8),
  add column daily_max_hours numeric(3,1) check (daily_max_hours between 3 and 8),
  add column learn_position_id uuid references positions(id) on delete set null,
  add column learn_from date,
  add column learn_to date,
  add column learn_half text check (learn_half in ('上午', '下午'));

-- 一月的設定（之後在人員名單改）
update pt_staff set shipping_lead = true where name in ('王瀞玉', '黃盈珊', '李睿懷');
update pt_staff set daily_min_hours = 7, daily_max_hours = 7.5 where name = '李睿懷';
update pt_staff
set learn_position_id = (select id from positions where name = '內勤窗口' and hour_based = true limit 1),
    learn_from = '2026-12-28', learn_to = '2027-01-31', learn_half = '上午'
where name = '王瀞玉';
