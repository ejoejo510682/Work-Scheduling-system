-- 新人學習（Cynthia 2026-11-29）：每週學習幾天、每次學習幾小時。有設的 PT 只排學習和任務：學習日跟當天做他二級崗位的三級老手
-- 同一段時間做這幾小時，另外加在崗位上限上面、不佔崗位時數；空白＝不是新人
alter table pt_staff
  add column learning_days_per_week smallint check (learning_days_per_week between 1 and 5),
  add column learning_hours numeric(3,1) check (learning_hours > 0 and learning_hours <= 6);
