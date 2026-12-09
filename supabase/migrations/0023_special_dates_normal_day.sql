-- 假日與檔期新增「當一般日」：自動算的檔期（雙字日、18號、25號）、週末順延過來的檔期、連假後加人都不算，照一般日子排（Cynthia 2026-12-10 選 A、甲）
alter table special_dates drop constraint special_dates_type_check;
alter table special_dates add constraint special_dates_type_check
  check (type in ('國定假日', '電商檔期', '出貨優先日', '颱風假／臨時停班', '當一般日'));
