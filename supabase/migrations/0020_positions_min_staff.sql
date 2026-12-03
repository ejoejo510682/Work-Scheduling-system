-- 新版崗位（時數制）「同時至少幾人」：排班時在時數上限內盡量讓每個時段都有這麼多人一起做，做不到的時段在試排頁提醒（Cynthia 2026-12-03）
-- null＝不限。出貨通常一個正職搭 PT，先設 2 人
alter table positions add column min_staff smallint check (min_staff >= 1);

update positions set min_staff = 2 where hour_based and name = '出貨';
