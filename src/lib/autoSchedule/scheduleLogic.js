// ============================================================================
// 自動排班演算法（GitHub issue #4 結論；原型在 prototype/schedule-algorithm 分支 commit 6fe9868）
// ----------------------------------------------------------------------------
// 一組「純函式」：沒有 fetch、沒有 Supabase client，輸入純資料、輸出純資料。
// 讀資料庫、寫回班表的部分在 loadInput.ts 跟 /api/auto-schedule。
//
// 主要進入點：generateWeekSchedule(input) => { schedule, warnings, ... }
//
// 跟原型不同的地方（正式系統的設定，2026-10-24）：
//   - 需求人數改成每個時段各一列，直接填平常／週一／出貨優先日的人數（取代原本 +1 的旗標）
//   - 週六 PT 的「多」「少」組改讀人員設定 saturday_group，不再用三級崗位數的中位數自動分
//   - 「颱風假／臨時停班」跟國定假日一樣整天不排、算進連假
//   - 正職一週最多 5 天（勞基法），輪到週六的正職由系統挑一天平日休假
// ============================================================================

// ----------------------------------------------------------------------------
// 一、常數（對照 CLAUDE.md 第四章 / supabase migrations 的 check 限制）
// ----------------------------------------------------------------------------

const SLOTS = ["上午出訂單前", "上午出訂單後", "下午出訂單前", "下午出訂單後", "出貨完成後"];

// 星期索引：0=一...5=六，6=日（週日不排班，店休）
const WEEKDAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"];

const GROUP_SHIPPING = "出貨組";
const GROUP_INBOUND = "進貨組";

// ----------------------------------------------------------------------------
// 二、日期工具（純函式，沿用 src/lib/date.ts 同樣「用字串處理日期」的作法，
//     避免時區換算誤差；這裡重新寫一份是因為本模組不能依賴專案內其他檔案，
//     要能被整個搬走）
// ----------------------------------------------------------------------------

function toDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function addDaysStr(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return toDateStr(new Date(y, m - 1, d + days));
}

// 0=一...5=六，6=日
function getWeekdayIndex(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const js = new Date(y, m - 1, d).getDay(); // 0=日...6=六
  return js === 0 ? 6 : js - 1;
}

function isSunday(dateStr) {
  return getWeekdayIndex(dateStr) === 6;
}

function isSaturday(dateStr) {
  return getWeekdayIndex(dateStr) === 5;
}

// 給定週一日期，回傳整週 7 天（一～日）
function getWeekDates(weekStartMonday) {
  return Array.from({ length: 7 }, (_, i) => addDaysStr(weekStartMonday, i));
}

// ----------------------------------------------------------------------------
// 三、電商檔期規律（複製自 src/lib/specialDates.ts 的邏輯：
//     雙字日／18號／25號 是固定重複規律，不用存資料庫，直接算）
// ----------------------------------------------------------------------------

function ecommerceCampaignLabel(dateStr) {
  const [, m, d] = dateStr.split("-").map(Number);
  if (d === m) return `雙${m}檔期`;
  if (d === 18) return "18號檔期";
  if (d === 25) return "25號檔期";
  return null;
}

// ----------------------------------------------------------------------------
// 四、出貨優先日判斷（第十四、十五次補充決議）
//
// 「不上班日」（不排班）＝週日、國定假日（週六是國定假日也算）。一般的週六照常上班。
// 「連假」＝連續的週六、週日、國定假日（補假、颱風假也存成國定假日），裡面至少要有一天國定假日；
//   一般的週末不算連假。連假天數照行事曆算，一般週六只要夾在裡面也算進去
//   （例：10/24 六、10/25 日光復節、10/26 一補假 → 3 天）。
// 出貨優先日（撿貨、包裝、無包裝出貨、出箱貨 +1，仍受 max_headcount 限制），只會落在
// 「上班的平日」（週一～週五、不是國定假日），週六一律不是出貨優先日：
//   (a) 檔期活動日：雙字日／18號／25號，或 special_dates 的「電商檔期」。檔期落在週六、週日或
//       國定假日，就順延到下一個上班的平日（例：25 號是週六或週日 → 下週一）
//   (b) 連假後：連假 1～3 天 → 連假後第 1 個上班的平日；連假 4 天以上 → 連假後第 1、2 個上班的平日
//       （春節先照 4 天以上處理，另外提醒規則待確認）
//   (c) special_dates 的「出貨優先日」：Cynthia 手動設定（例如臨時大量訂單）
// 同一天符合好幾個理由也只算一次，人數照崗位管理設定的「出貨優先日」人數。
// 第十六、十七次補充決議：無包裝出貨、出箱貨在「只因為是連假後第 2 個出貨優先日」的那天不加人（fullExtra=false），
// 撿貨、包裝照樣用出貨優先日人數；無包裝出貨週一照週一人數。
// ----------------------------------------------------------------------------

const SPRING_FESTIVAL_NAMES = ["春節", "農曆除夕", "小年夜"];

// 颱風假／臨時停班跟國定假日一樣不排班、算進連假
const CLOSED_DATE_TYPES = ["國定假日", "颱風假／臨時停班"];

function isHolidayDate(dateStr, specialDates) {
  return specialDates.some((s) => s.date === dateStr && CLOSED_DATE_TYPES.includes(s.type));
}

// 排班用：週日、國定假日不上班；一般週六照常上班
function isWorkingDay(dateStr, specialDates) {
  return !isSunday(dateStr) && !isHolidayDate(dateStr, specialDates);
}

// 出貨優先日只會落在這種日子：週一～週五、不是國定假日
function isWorkingWeekday(dateStr, specialDates) {
  return getWeekdayIndex(dateStr) <= 4 && !isHolidayDate(dateStr, specialDates);
}

// 連假裡的一天：週六、週日、國定假日
function isRunDay(dateStr, specialDates) {
  return getWeekdayIndex(dateStr) >= 5 || isHolidayDate(dateStr, specialDates);
}

// 剛好在 dateStr 前一天結束的連假（往回找連續的週六／週日／國定假日，裡面要有國定假日），沒有回傳 null
function holidayRunEndingBefore(dateStr, specialDates) {
  const days = [];
  for (let back = 1; back <= 60; back++) {
    const d = addDaysStr(dateStr, -back);
    if (!isRunDay(d, specialDates)) break;
    days.unshift(d);
  }
  const rows = specialDates.filter((s) => CLOSED_DATE_TYPES.includes(s.type) && days.includes(s.date));
  if (rows.length === 0) return null;
  return { start: days[0], end: days[days.length - 1], length: days.length, rows };
}

// 假日與檔期登記「當一般日」：這天不管是檔期、週末順延過來的檔期還是連假後，都照一般日子排（2026-12-10 Cynthia 選 A）
function isNormalDay(dateStr, specialDates) {
  return specialDates.some((s) => s.date === dateStr && s.type === "當一般日");
}

// 這天本身的檔期理由（規律或 special_dates 的電商檔期列），沒有回傳 null
function campaignOn(dateStr, specialDates) {
  const row = specialDates.find((s) => s.date === dateStr && s.type === "電商檔期");
  if (row) return { label: `電商檔期：${row.name}`, row };
  const label = ecommerceCampaignLabel(dateStr);
  return label ? { label: `電商檔期：${label}`, row: null } : null;
}

/**
 * 判斷某天是不是「出貨優先日」，以及加人數是多少。
 * 回傳 { isPriority, reason, extraHeadcount, nonWorking, springFestival }；
 * 不上班日（週日、國定假日）nonWorking=true；週六、不上班日一律 isPriority=false。
 */
function isPriorityShippingDay(dateStr, specialDates) {
  const none = (nonWorking) => ({ isPriority: false, reason: null, extraHeadcount: 0, nonWorking, springFestival: false, isFirstAfterRun: false, isSecondAfterRun: false, fullExtra: false });
  if (!isWorkingDay(dateStr, specialDates)) return none(true);
  if (!isWorkingWeekday(dateStr, specialDates)) return none(false); // 一般週六照常上班，但不是出貨優先日
  if (isNormalDay(dateStr, specialDates)) return none(false);

  const reasons = [];
  let springFestival = false;
  // fullExtra：這天有「全部崗位都加人」的理由（檔期含順延、連假後第 1 天、手動）。只因為是連假後第 2 天時為 false，
  // 無包裝出貨、出箱貨那天不加人（第十六、十七次補充決議）
  let fullExtra = false;
  let isFirstAfterRun = false;
  let isSecondAfterRun = false;

  const own = campaignOn(dateStr, specialDates);
  if (own) {
    fullExtra = true;
    reasons.push(own.label);
  }
  // 緊接在今天之前、不是上班平日的日子（週六、週日、國定假日）：裡面的檔期順延到今天
  for (let back = 1; back <= 60; back++) {
    const d = addDaysStr(dateStr, -back);
    if (isWorkingWeekday(d, specialDates)) break;
    const moved = campaignOn(d, specialDates);
    if (moved) {
      fullExtra = true;
      reasons.push(`${moved.label}（${d} 不是上班的平日，順延到這天）`);
    }
  }

  // 連假後第 1 個上班平日
  const addRun = (run, nth) => {
    reasons.push(`連假（${run.start}～${run.end}，共 ${run.length} 天）後第 ${nth} 個上班日`);
    if (run.rows.some((r) => SPRING_FESTIVAL_NAMES.some((n) => (r.name || "").includes(n)))) springFestival = true;
  };
  const run1 = holidayRunEndingBefore(dateStr, specialDates);
  if (run1) {
    addRun(run1, 1);
    isFirstAfterRun = true;
    fullExtra = true;
  }
  // 連假 4 天以上 → 第 2 個上班平日也算：往回跳過一般週末，找到前一個上班平日，看它是不是某個 4 天以上連假後的第 1 天
  let prev = addDaysStr(dateStr, -1);
  while (getWeekdayIndex(prev) >= 5 && !isHolidayDate(prev, specialDates)) prev = addDaysStr(prev, -1);
  if (!run1 && isWorkingWeekday(prev, specialDates)) {
    const run0 = holidayRunEndingBefore(prev, specialDates);
    if (run0 && run0.length >= 4) {
      addRun(run0, 2);
      isSecondAfterRun = true;
    }
  }

  const manual = specialDates.find((s) => s.date === dateStr && s.type === "出貨優先日");
  if (manual) {
    fullExtra = true;
    reasons.push(`手動設定的出貨優先日：${manual.name}`);
  }

  if (reasons.length === 0) return none(false);
  return {
    isPriority: true,
    reason: reasons.join("、"),
    extraHeadcount: 1,
    nonWorking: false,
    springFestival,
    isFirstAfterRun,
    isSecondAfterRun,
    fullExtra,
  };
}

// ----------------------------------------------------------------------------
// 五、可上班範圍是否涵蓋某時段
//     複製自 src/lib/schedule.ts 的 isAvailableForSlot，保持跟正式系統一致：
//     「出貨完成後」只有登記「全天」的人可以上。
// ----------------------------------------------------------------------------

const MORNING_SLOTS = ["上午出訂單前", "上午出訂單後"];
const AFTERNOON_SLOTS = ["下午出訂單前", "下午出訂單後"];

// 人力精實替登記「全天」的人休上午時用：下午照常上到出貨完成後（登記「只下午」的人不上出貨完成後）
const LEAN_AFTERNOON = "下午到收班";

function isAvailableForSlot(range, slot) {
  if (range === "全天休假") return false;
  if (range === "全天") return true;
  if (range === LEAN_AFTERNOON) return AFTERNOON_SLOTS.includes(slot) || slot === "出貨完成後";
  if (range === "只上午") return MORNING_SLOTS.includes(slot);
  if (range === "只下午") return AFTERNOON_SLOTS.includes(slot);
  return false;
}

function getAvailability(ptId, dateStr, availabilityRows) {
  return availabilityRows.find((a) => a.pt_id === ptId && a.date === dateStr) || null;
}

// ----------------------------------------------------------------------------
// 六、能力相關
// ----------------------------------------------------------------------------

function getLevel(ptId, positionId, abilities) {
  const row = abilities.find((a) => a.pt_id === ptId && a.position_id === positionId);
  return row ? row.level : 1; // 沒登記視為一級（不會）
}

// 數某人「三級崗位」的數量，可限定在某個崗位集合內（用於「同組內三級崗位多的先排」）
function countLevel3(ptId, abilities, positionIds) {
  return abilities.filter(
    (a) => a.pt_id === ptId && a.level === 3 && (!positionIds || positionIds.includes(a.position_id))
  ).length;
}

// ----------------------------------------------------------------------------
// 七、排班情境（context）：把一週會重複用到的東西包起來，減少參數傳遞
// ----------------------------------------------------------------------------

// 【修正 4】崗位要先過濾 is_active（已停用，例如「處理團購訂單」）跟
// included_in_auto_schedule（任務型崗位，怎麼排還沒定案、自動排班先完全跳過：
// 目前是「處理批發訂單」「處理退貨」「盤點」三個）。
// 過濾後的 positions 才是整個排班流程會用到的崗位清單，被濾掉的崗位從頭到尾不會
// 出現在任何候選名單、目標人數、警示訊息裡，等於「單純當它不存在」。
function buildContext(input) {
  const { positions, staff, abilities, headcounts, slotMap, availability, specialDates } = input;

  const usablePositions = positions.filter((p) => p.is_active !== false && p.included_in_auto_schedule !== false);

  const positionById = new Map(usablePositions.map((p) => [p.id, p]));
  // position_headcount：有綁時段的崗位每個時段一列；slot 為 null 的那列給沒綁時段的彈性崗位
  const headcountRows = new Map(headcounts.map((h) => [`${h.position_id}|${h.slot || ""}`, h]));
  const activeStaff = staff.filter((s) => s.is_active);

  const slotsForPosition = new Map();
  for (const p of usablePositions) {
    slotsForPosition.set(
      p.id,
      slotMap.filter((sm) => sm.position_id === p.id).map((sm) => sm.slot)
    );
  }

  const shippingPositionIds = usablePositions.filter((p) => p.group === GROUP_SHIPPING).map((p) => p.id);
  const inboundPositionIds = usablePositions.filter((p) => p.group === GROUP_INBOUND).map((p) => p.id);

  return {
    positions: usablePositions,
    positionById,
    // 手動鎖定的格子可能落在不納入自動排班的崗位（例如處理批發訂單），查名稱要用完整清單
    allPositionById: new Map(positions.map((p) => [p.id, p])),
    slotMap, // 完整的 position_slot_map（含不自動排的崗位），檢查手動備援的崗位這個時段有沒有開用
    // ptId -> Set(date)：「預先佔用」的日子＝手動鎖定格子的日子（applyLockedRows）＋有優先人選
    // 的崗位整週先規劃排到的日子（planPreferredPositions）。這些日子一開始就算進 PT 4 天上限
    lockedDaysByPt: new Map(),
    ptMaxDays: ptMaxDaysFor(input.weekStart, specialDates),
    weeklyDayLimits: new Map(Object.entries(input.weeklyDayLimits || {})), // ptId -> 本週最多天數（可上班範圍登記頁設定）
    // ptId -> 這個月登記全天休假的天數（挑人時請假少的優先）
    monthLeave: new Map(Object.entries(input.monthLeaveCounts || {})),
    // 第十次補充決議：崗位優先人選 position_id -> [pt_id...]（rank 小的在前）
    preferredByPosition: buildPreferredMap(input),
    dailyDriverId: findDailyDriverId(usablePositions, activeStaff, abilities, input),
    openWeekdays: getWeekDates(input.weekStart).slice(0, 5).filter((d) => !isHolidayDate(d, specialDates)).length,
    taskTemplates: input.taskTemplates || [],
    taskRequests: input.taskRequests || [],
    lastSaturday: buildLastSaturdayMap(input), // ptId -> 最近一次上週六的日期（週六輪流用）
    positionHistory: buildPositionHistory(input), // ptId|positionId -> 上週做這個崗位幾格（崗位輪流用）
    saturdayRotation: null, // 這週六怎麼挑人的說明（畫面上顯示用），見 assignSaturday
    fillTrace: [], // 每個時段崗位的補人順序與「能排人數」（驗證能排的人越少越先排用），見 fillByScarcity
    preferredPlan: [], // 有優先人選的崗位整週先規劃的結果，見 planPreferredPositions
    inboundPlan: new Map(), // date -> [ptId]：那天做進貨的進貨組 PT，見 planInboundPtDays
    slotTargets: new Map(), // date|slot|positionId -> 那格的目標人數（任務把人從處理進貨移走後要重算缺口用）
    taskLog: [], // 任務型崗位每一筆任務怎麼處理（排入／代班／跳過／留空），見 processTemplatesForDay、processRequestsForDay
    headcountRows,
    activeStaff,
    abilities,
    // 複製一份：正職自動休假會加進「全天休假」列（planFullTimeDaysOff），不能動到呼叫端的資料
    availability: [...availability],
    specialDates,
    slotsForPosition,
    shippingPositionIds,
    inboundPositionIds,
    // 執行過程中累積的狀態
    ptDaysUsedThisWeek: new Map(activeStaff.map((s) => [s.id, 0])),
    assignedTodayBySlot: new Map(), // key: date+slot -> Set(ptId) 誰在這個時段已經有「第一任務」
    scheduleRows: [],
    warnings: [],
    priorityDaysFound: [],
  };
}

function slotKey(date, slot) {
  return `${date}__${slot}`;
}

function isAssignedThisSlot(ctx, date, slot, ptId) {
  const set = ctx.assignedTodayBySlot.get(slotKey(date, slot));
  return !!set && set.has(ptId);
}

function markAssignedThisSlot(ctx, date, slot, ptId) {
  const key = slotKey(date, slot);
  if (!ctx.assignedTodayBySlot.has(key)) ctx.assignedTodayBySlot.set(key, new Set());
  ctx.assignedTodayBySlot.get(key).add(ptId);
}

// 【修正 4】positions.max_headcount：某個崗位在某個時段「物理上」的絕對人數上限
// （目前只有「包裝」= 4，因為包裝站只有 4 個實體工位）。這跟 position_headcount
// 基準人數是不同的概念：基準是「正常情況要排幾人」，上限是「無論如何都不能超過」，
// 出貨優先日加人、平均分攤補人、正職強制上工……所有路徑都要檔在這道關卡之後。
function currentPriorityCount(ctx, date, slot, positionId) {
  return ctx.scheduleRows.filter(
    (r) => r.date === date && r.slot === slot && r.position_id === positionId && r.priority === 1
  ).length;
}

// 第五次補充決議：max_headcount 算的是「第一任務＋備援」合計（包裝站 4 個工位，
// 做完撿貨過來支援包裝的人也要佔一個工位），所以這裡不分 priority 全部算
function occupiedCount(ctx, date, slot, positionId) {
  return ctx.scheduleRows.filter((r) => r.date === date && r.slot === slot && r.position_id === positionId).length;
}

function hasCapacity(ctx, date, slot, position) {
  if (position.max_headcount == null) return true;
  return occupiedCount(ctx, date, slot, position.id) < position.max_headcount;
}

function buildPreferredMap(input) {
  const map = new Map();
  const rows = [...(input.positionPreferredStaff || [])].sort((a, b) => a.rank - b.rank);
  for (const r of rows) {
    if (!map.has(r.position_id)) map.set(r.position_id, []);
    map.get(r.position_id).push(r.pt_id);
  }
  return map;
}

// 車趟每天都要有人（2026-11-06）：車趟人選週一～週五天天上班，不受 PT 4 天上限；週六不算在內。
// 人選＝車趟優先人選第 1 位；沒設優先人選時，取車趟三級的人
const DAILY_POSITION_NAME = "車趟";
function findDailyDriverId(positions, activeStaff, abilities, input) {
  const position = positions.find((p) => p.name === DAILY_POSITION_NAME);
  if (!position) return null;
  const preferred = (buildPreferredMap(input).get(position.id) || []).find((id) => activeStaff.some((s) => s.id === id));
  if (preferred) return preferred;
  const level3 = activeStaff.filter((s) => getLevel(s.id, position.id, abilities) === 3).sort((a, b) => a.name.localeCompare(b.name));
  return level3.length ? level3[0].id : null;
}

function canWorkSaturday(staffRow) {
  return staffRow.can_work_saturday !== false;
}

// 第五次補充決議：性別限制是「能不能排」，跟能力等級（會不會做）分開。
// positions.gender_restriction 為 null＝不限；目前只有出箱貨限「男」
function genderMatches(staffRow, position) {
  return !position || !position.gender_restriction || (!!staffRow && staffRow.gender === position.gender_restriction);
}

// 進貨組的人支援出貨時，只排人員設定的那個崗位（2026-10-25：連陳軒只排撿貨）；沒設定＝不限
function supportPositionMatches(staffRow, position) {
  return (
    !staffRow ||
    !position ||
    staffRow.primary_group !== GROUP_INBOUND ||
    position.group !== GROUP_SHIPPING ||
    !staffRow.shipping_support_position_id ||
    staffRow.shipping_support_position_id === position.id
  );
}

// 能不能被自動排到這個崗位（能力另外看）
function positionAllowed(staffRow, position) {
  return genderMatches(staffRow, position) && supportPositionMatches(staffRow, position);
}

function positionAllowedById(ctx, ptId, position) {
  return positionAllowed(ctx.activeStaff.find((s) => s.id === ptId), position);
}

function lookupStaffName(ctx, ptId) {
  const s = ctx.activeStaff.find((x) => x.id === ptId);
  return s ? s.name : ptId;
}

// ----------------------------------------------------------------------------
// 七之一、手動鎖定的格子（票1 第三次補充決議：手動調整後重排整週）
//
// input.currentWeekSchedule = 這週目前的 daily_schedule 內容。只有 source='manual'
// 的列會被當成「鎖定」讀進來；source='auto' 的列一律丟掉、整週重新計算（草稿階段
// 還沒跟任何人講定，所以以整體最好的組合為優先，不需要盡量維持上一次的安排）。
//
// 鎖定的列在排班一開始就先寫進 ctx.scheduleRows，所以它自然會：
//   - 佔掉那個人那個時段（markAssignedThisSlot）
//   - 算進該崗位的人數與 max_headcount（currentPriorityCount 是直接數 scheduleRows）
//   - 算進 PT 每週 4 天上限（ptDaysUsedThisWeek 一開始就先把鎖定的日子算進去，
//     等於「預留」那幾天；見 isUnderWeeklyCap）
//   - 算進印訂單輪排（見 computePrinterRotation 的 lockedPrinterByDate）
// 鎖定的列本身違反規則時，照樣保留（尊重 Cynthia 的調整），只在提醒裡標出來。
// ----------------------------------------------------------------------------

function applyLockedRows(ctx, input) {
  // manual（手動改過）跟 locked（照系統排的鎖住）都保留，只有 auto 每次重算
  const locked = (input.currentWeekSchedule || []).filter((r) => r.source !== "auto");

  for (const r of locked) {
    const position = ctx.allPositionById.get(r.position_id);
    const priority = r.priority || 1;
    if (priority === 1 && isAssignedThisSlot(ctx, r.date, r.slot, r.pt_id)) {
      ctx.warnings.push({
        type: "locked",
        date: r.date,
        message: `手動鎖定：${lookupStaffName(ctx, r.pt_id)} 在 ${r.date} ${r.slot} 同時被鎖定在兩個崗位（第一任務重複），請確認`,
      });
    }
    ctx.scheduleRows.push({
      date: r.date,
      slot: r.slot,
      position_id: r.position_id,
      position_name: position ? position.name : r.position_id,
      pt_id: r.pt_id,
      pt_name: lookupStaffName(ctx, r.pt_id),
      priority,
      source: "manual",
      ...(r.task ? { task: r.task } : {}),
    });
    if (priority === 1) markAssignedThisSlot(ctx, r.date, r.slot, r.pt_id);
    if (!ctx.lockedDaysByPt.has(r.pt_id)) ctx.lockedDaysByPt.set(r.pt_id, new Set());
    ctx.lockedDaysByPt.get(r.pt_id).add(r.date);
  }

  for (const [ptId, days] of ctx.lockedDaysByPt) {
    ctx.ptDaysUsedThisWeek.set(ptId, days.size);
  }

  validateLockedRows(ctx, locked);
}

// 自動排班時只檢查手動鎖定的格子；週排班表即時檢查（checkWeekSchedule）時檢查全部格子，訊息不提「手動鎖定」
function validateLockedRows(ctx, locked, { prefix = "手動鎖定違反規則", suffix = "（已保留這個手動調整）" } = {}) {
  const flag = (r, why) =>
    ctx.warnings.push({
      type: "locked",
      date: r.date,
      slot: r.slot,
      positionId: r.position_id,
      ptId: r.pt_id,
      message: `${prefix}：${lookupStaffName(ctx, r.pt_id)} ${r.date} ${r.slot}「${(ctx.allPositionById.get(r.position_id) || {}).name || r.position_id}」—${why}${suffix}`,
    });

  for (const r of locked) {
    const staffRow = ctx.activeStaff.find((s) => s.id === r.pt_id);
    if (!staffRow) continue;
    const avail = getAvailability(r.pt_id, r.date, ctx.availability);
    if (avail && !isAvailableForSlot(avail.range, r.slot)) flag(r, `當天登記「${avail.range}」，這個時段不在可上班範圍內`);
    if (isSaturday(r.date) && !canWorkSaturday(staffRow)) flag(r, "這個人固定不能上週六");
    if (getLevel(r.pt_id, r.position_id, ctx.abilities) === 1) flag(r, "這個崗位的能力是一級（不能排）");
    if (r.priority === 2 && !ctx.slotMap.some((sm) => sm.position_id === r.position_id && sm.slot === r.slot)) {
      flag(r, "手動備援的崗位在這個時段沒有開");
    }
    const position = ctx.allPositionById.get(r.position_id);
    if (position && !genderMatches(staffRow, position)) flag(r, `這個崗位限${position.gender_restriction}性，${staffRow.name}是${staffRow.gender}性`);
    if (position && position.max_headcount != null) {
      // 上限含備援：第一任務＋備援合計（此時只有手動鎖定的列，自動排班還沒開始）
      const count = occupiedCount(ctx, r.date, r.slot, r.position_id);
      if (count > position.max_headcount) flag(r, `這個時段「${position.name}」手動鎖定的第一任務＋備援已經 ${count} 人，超過上限 ${position.max_headcount} 人`);
    }
  }

  for (const [ptId, days] of ctx.lockedDaysByPt) {
    const staffRow = ctx.activeStaff.find((s) => s.id === ptId);
    if (staffRow && staffRow.employment_type === "PT" && days.size > ptCap(ctx, staffRow)) {
      ctx.warnings.push({
        type: "locked",
        date: [...days].sort()[0],
        ptId,
        message: `${prefix}：PT ${staffRow.name} 本週排了 ${days.size} 天，超過本週 ${ptCap(ctx, staffRow)} 天上限${suffix}`,
      });
    }
  }
}

// 手動鎖定的備援（priority＝2）要等整週排完才看得出來的問題，只提醒、照樣保留：
//   - 這個人這個時段沒有主要任務（備援是做完主要任務才去支援）
//   - 備援崗位跟主要任務是同一個崗位
//   - 能力二級，但這個崗位這個時段沒有三級的人
// 預設的備援對應（撿貨 → 包裝）只管自動排班，手動可以選這個時段有開的任何崗位。
function validateLockedBackupsAfterFill(ctx, { allRows = false } = {}) {
  for (const r of ctx.scheduleRows.filter((x) => (allRows || x.source === "manual") && x.priority === 2)) {
    const name = lookupStaffName(ctx, r.pt_id);
    const position = ctx.allPositionById.get(r.position_id);
    const posName = position ? position.name : r.position_id;
    const flag = (why) =>
      ctx.warnings.push({
        type: "locked",
        date: r.date,
        slot: r.slot,
        positionId: r.position_id,
        ptId: r.pt_id,
        message: `${allRows ? "不符合規則" : "手動鎖定的備援"}：${name} ${r.date} ${r.slot}「${posName}（備援）」—${why}${allRows ? "" : "（已保留這個手動調整）"}`,
      });
    const primary = ctx.scheduleRows.find((x) => x.date === r.date && x.slot === r.slot && x.pt_id === r.pt_id && x.priority === 1);
    if (!primary) flag("這個人這個時段沒有主要任務");
    else if (primary.position_id === r.position_id) flag("跟這個人這個時段的主要任務是同一個崗位");
    if (
      getLevel(r.pt_id, r.position_id, ctx.abilities) === 2 &&
      !ctx.scheduleRows.some(
        (x) => x.date === r.date && x.slot === r.slot && x.position_id === r.position_id && getLevel(x.pt_id, r.position_id, ctx.abilities) === 3
      )
    ) {
      flag("能力二級，這個崗位這個時段沒有三級的人陪同");
    }
  }
}

// 這個人這個時段已經鎖定當這個崗位的備援：第一任務不能再排同一個崗位（2026-11-01 修正：重排後同崗位又是第一任務又是備援）
function hasBackupHere(ctx, date, slot, ptId, positionId) {
  return ctx.scheduleRows.some(
    (r) => r.date === date && r.slot === slot && r.pt_id === ptId && r.position_id === positionId && r.priority === 2
  );
}

function commitAssignment(ctx, date, slot, position, ptId, priority) {
  const staffRow = ctx.activeStaff.find((s) => s.id === ptId);
  ctx.scheduleRows.push({
    date,
    slot,
    position_id: position.id,
    position_name: position.name,
    pt_id: ptId,
    pt_name: staffRow ? staffRow.name : ptId,
    priority,
    source: "auto",
  });
  if (priority === 1) markAssignedThisSlot(ctx, date, slot, ptId);
}

// ----------------------------------------------------------------------------
// 八、能力門檻檢查：一級不能排；二級要「同時段、同崗位」已有一位三級才能排
//
// 【開放判斷 #5】同一人在同一時段，是否能「第一任務＋別人崗位的第二任務（備援）」
// 同時存在？決定：可以。daily_schedule 的 priority 欄位本來就是設計成「同一人在
// 同一時段可以有第一、第二任務」（見 migration 0002 註解），所以備援指的是「這個
// 人本身已經在排的崗位之外，多標記一個他也能支援的崗位」，不是找另一個閒置的人、
// 也不會造成這個人要分身去別的崗位。因此備援資格檢查只針對「這個人自己的能力」，
// 不會再去檢查他是否已經被佔用。
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// 九、候選人排序
//
// 【開放判斷 #4】「三級崗位多」同分時怎麼排序？決定：
//   0. 週六「多」組的 PT 在前（2026-10-25：多組優先排滿天數）
//   1. 三級崗位數（在相關組別內）多的在前
//   2. 這個月請假（登記全天休假）少的在前——配合度高的人多給一些天數（2026-10-25 補充決議）
//   3. 本週目前已經被排的天數少的在前（讓工作量盡量平均分散，不要每次都同一批人被疊加）
//   4. 姓名字串排序（純粹為了讓同一份資料每次跑出來的結果都一樣、方便 Cynthia 比對；
//      這個順序本身沒有業務意義，只是一個穩定、確定性的 tie-break，Cynthia 如果有
//      想要的優先順序（例如資深／年齡）可以再換）
// ----------------------------------------------------------------------------

// 人員名單的排班順序（2026-11-18）排在所有規則最前面
const ORDER_RANK = { 優先: 0, 一般: 1, 最後: 2 };
const orderRank = (s) => ORDER_RANK[s && s.schedule_order] ?? ORDER_RANK.一般;

function rankCandidates(candidateIds, ctx, groupPositionIds) {
  const staffOf = (id) => ctx.activeStaff.find((s) => s.id === id);
  const highGroup = (id) => (staffOf(id)?.saturday_group === "多" ? 0 : 1);
  return [...candidateIds].sort((a, b) => {
    if (orderRank(staffOf(a)) !== orderRank(staffOf(b))) return orderRank(staffOf(a)) - orderRank(staffOf(b));
    if (highGroup(a) !== highGroup(b)) return highGroup(a) - highGroup(b);

    const l3a = countLevel3(a, ctx.abilities, groupPositionIds);
    const l3b = countLevel3(b, ctx.abilities, groupPositionIds);
    if (l3a !== l3b) return l3b - l3a;

    const leaveA = ctx.monthLeave.get(a) || 0;
    const leaveB = ctx.monthLeave.get(b) || 0;
    if (leaveA !== leaveB) return leaveA - leaveB;

    const daysA = ctx.ptDaysUsedThisWeek.get(a) || 0;
    const daysB = ctx.ptDaysUsedThisWeek.get(b) || 0;
    if (daysA !== daysB) return daysA - daysB;

    const staffA = ctx.activeStaff.find((s) => s.id === a);
    const staffB = ctx.activeStaff.find((s) => s.id === b);
    return (staffA ? staffA.name : a).localeCompare(staffB ? staffB.name : b, "zh-Hant");
  });
}

// ----------------------------------------------------------------------------
// 十、PT 每週 4 天上限 + 可上班範圍 → 算出某天「可以考慮」的人
// ----------------------------------------------------------------------------

// ptDaysUsedThisWeek 一開始就包含「手動鎖定的日子」（預留），所以排其他天時會把
// 鎖定的那幾天先扣掉；排的正好是鎖定的那天時，那天本來就算過了，不會多用一天
// PT 一週最多 4 天，連假週少一個工作天就少一天（2026-10-25 補充決議，見 ptMaxDaysFor）；
// 正職一週最多 5 天（勞基法每週 40 小時，週六也算一天）
const PT_MAX_DAYS = 4;
const FULL_TIME_MAX_DAYS = 5;

// 一般週一～週六 6 個工作天 → 4 天；國定假日、颱風假每少一個工作天，上限就少一天（最少 1 天）
function ptMaxDaysFor(weekStart, specialDates) {
  const closed = getWeekDates(weekStart).slice(0, 6).filter((d) => isHolidayDate(d, specialDates)).length;
  return Math.max(1, PT_MAX_DAYS - closed);
}

// 週六「多」組的 PT（會的崗位多）不受連假週減少影響，最多都可以排 4 天（2026-10-25 補充決議）
// 可上班範圍登記頁設的「本週最多天數」只會往下調（2026-11-18）；車趟的人天天上班，不受影響
function ptCap(ctx, staffRow) {
  if (staffRow.id === ctx.dailyDriverId) return ctx.openWeekdays;
  const rule = staffRow.saturday_group === "多" ? PT_MAX_DAYS : ctx.ptMaxDays;
  const limit = ctx.weeklyDayLimits.get(staffRow.id);
  return limit ? Math.min(rule, limit) : rule;
}

function isUnderWeeklyCap(ptId, staffRow, ctx, date) {
  const lockedDays = ctx.lockedDaysByPt.get(ptId);
  if (date && lockedDays && lockedDays.has(date)) return true;
  const cap = staffRow.employment_type === "PT" ? ptCap(ctx, staffRow) : FULL_TIME_MAX_DAYS;
  return (ctx.ptDaysUsedThisWeek.get(ptId) || 0) < cap;
}

// 第十一次補充決議：pt_staff.auto_schedule_weekdays＝false 的人（內勤，目前是許庭瑄）週一～週五
// 完全不自動排，只在 Cynthia 手動指派（鎖定）時出現；週六不受影響。
function autoScheduleOk(staffRow, date) {
  return isSaturday(date) || !staffRow || staffRow.auto_schedule_weekdays !== false;
}

// 「這個人這個時段能不能被自動排」：照當天登記的可上班範圍，再加上平日不自動排的人一律不行。
// 幾乎所有自動排班的流程（候選池、印單、正職保底、整週先規劃、週六挑人）都經過這裡，
// 所以平日不自動排的規則集中在這一處；手動鎖定的檢查（validateLockedRows）直接看可上班範圍，不受影響。
function isAvailableForSlotToday(ptId, date, slot, ctx) {
  if (!autoScheduleOk(ctx.activeStaff.find((s) => s.id === ptId), date)) return false;
  const avail = getAvailability(ptId, date, ctx.availability);
  if (!avail) {
    // 未登記可上班時間：票2 決議第十條，預設視為全天可上班，但要列入草稿提醒
    if (!ctx.warnings.some((w) => w.type === "missing_availability" && w.date === date && w.ptId === ptId)) {
      const staffRow = ctx.activeStaff.find((s) => s.id === ptId);
      ctx.warnings.push({
        type: "missing_availability",
        date,
        ptId,
        message: `${staffRow ? staffRow.name : ptId} 在 ${date} 沒有登記可上班時間，暫時視為全天可上班`,
      });
    }
    return true;
  }
  return isAvailableForSlot(avail.range, slot);
}

// ----------------------------------------------------------------------------
// 十一、挑人順序主邏輯（票1 第二次補充決議：取消「不固定」組別後的版本）：
//   step1：各組先用主要組別相符的人填；同組內三級崗位多的先排
//   step2：出貨仍缺 → 平常不補；只有出貨優先日才用進貨組的人補
//   step3：進貨仍缺 → 用排不進出貨崗位的出貨組人員補
//   step4：仍有剩餘 → 不排班，標示「人力過剩」（在每天結束後統一算）
// ----------------------------------------------------------------------------

function buildEligiblePool(positionIds, date, slot, ctx, excludeIds) {
  const exclude = excludeIds || new Set();
  return ctx.activeStaff
    .filter((s) => !exclude.has(s.id))
    .filter((s) => isUnderWeeklyCap(s.id, s, ctx, date))
    .filter((s) => isAvailableForSlotToday(s.id, date, slot, ctx))
    .filter((s) => !isAssignedThisSlot(ctx, date, slot, s.id))
    .filter((s) =>
      positionIds.some((pid) => getLevel(s.id, pid, ctx.abilities) >= 2 && positionAllowed(s, ctx.positionById.get(pid)))
    )
    .map((s) => s.id);
}

// 崗位輪流（2026-11-03 使用者決議）：上週加這週已經排的格子裡，做這個崗位次數少的人先排，
// 以時段為單位（同一天上午撿貨、下午包裝也可以）；次數一樣才照原本的挑人順序。優先人選不輪
function rotateByPosition(ctx, positionId, rankedIds) {
  const count = (ptId) =>
    (ctx.positionHistory.get(`${ptId}|${positionId}`) || 0) +
    ctx.scheduleRows.filter((r) => r.pt_id === ptId && r.position_id === positionId && r.priority === 1).length;
  const counts = new Map(rankedIds.map((id) => [id, count(id)]));
  return rankedIds.map((id, i) => ({ id, i })).sort((a, b) => counts.get(a.id) - counts.get(b.id) || a.i - b.i).map((x) => x.id);
}

// 把一個候選池塞進一個崗位的目標人數，回傳實際補進去的人數
function fillPosition(ctx, date, slot, position, target, candidatePool, groupPositionIdsForRanking) {
  if (target <= 0) return 0;
  let filledCount = currentPriorityCount(ctx, date, slot, position.id);
  if (filledCount >= target) return 0;

  // 性別限制：不符合的人直接不列入這個崗位的候選
  const remainingPool = candidatePool.filter(
    (id) =>
      !isAssignedThisSlot(ctx, date, slot, id) &&
      positionAllowedById(ctx, id, position) &&
      !hasBackupHere(ctx, date, slot, id, position.id)
  );
  // 第十次補充決議：這個崗位有設優先人選的話，候選池裡的優先人選照 rank 排在最前面，
  // 其他人再照一般挑人順序（能力、性別、可上班、4 天上限等條件，候選池跟下面的能力檢查已經處理）
  const preferred = (ctx.preferredByPosition.get(position.id) || []).filter((id) => remainingPool.includes(id));
  const rotated = rotateByPosition(ctx, position.id, rankCandidates(remainingPool.filter((id) => !preferred.includes(id)), ctx, groupPositionIdsForRanking));
  // 正職當主力（2026-11-19）：正職本來就整天上班，位子不夠時正職先排，PT 排不到的半天交給人力精實放假
  const isFullTime = (id) => ctx.activeStaff.find((s) => s.id === id)?.employment_type === "正職";
  const ranked = [...preferred, ...rotated.filter(isFullTime), ...rotated.filter((id) => !isFullTime(id))];

  let added = 0;
  // 第一輪：三級的人（target 已經在 baseTarget 裡鉏過 max_headcount，這裡的
  // hasCapacity 檢查是防呆：萬一呼叫端自己傳了一個超過上限的 target 進來，
  // 也不會讓單一崗位單一時段的人數衝破硬性上限）
  for (const ptId of ranked) {
    if (filledCount >= target || !hasCapacity(ctx, date, slot, position)) break;
    if (getLevel(ptId, position.id, ctx.abilities) === 3) {
      commitAssignment(ctx, date, slot, position, ptId, 1);
      filledCount++;
      added++;
    }
  }
  // 第二輪：二級的人（此崗位此時段已經有三級的人陪同才能排）
  const hasLevel3Now = ctx.scheduleRows.some(
    (r) =>
      r.date === date &&
      r.slot === slot &&
      r.position_id === position.id &&
      r.priority === 1 &&
      getLevel(r.pt_id, position.id, ctx.abilities) === 3
  );
  if (hasLevel3Now) {
    for (const ptId of ranked) {
      if (filledCount >= target || !hasCapacity(ctx, date, slot, position)) break;
      if (isAssignedThisSlot(ctx, date, slot, ptId)) continue;
      if (getLevel(ptId, position.id, ctx.abilities) === 2) {
        commitAssignment(ctx, date, slot, position, ptId, 1);
        filledCount++;
        added++;
      }
    }
  }
  return added;
}

// 計算某崗位在某時段/當天的目標需求人數（基準人數 + 出貨優先日加人 + 平日保底/分攤規則）
// 這個函式只算「理論目標」，實際填不填得滿要看有沒有人；詳細的平均分攤邏輯在
// assignSlot 裡面，因為分攤需要知道「剩餘人力夠不夠兩邊都滿足」才能決定怎麼砍。
// 人數照崗位管理的設定：週一到週五當天有填就用當天的人數（2026-11-19），出貨優先日有填就用出貨優先日的人數（兩個都符合取較多的），
// 最後一律被 max_headcount（同時段上限，含備援）鉏住。
const SECOND_DAY_NO_EXTRA = ["無包裝出貨", "出箱貨"];
const WEEKDAY_HEADCOUNT_COLUMNS = ["monday_headcount", "tuesday_headcount", "wednesday_headcount", "thursday_headcount", "friday_headcount"];

function headcountRow(ctx, positionId, slot) {
  return ctx.headcountRows.get(`${positionId}|${slot || ""}`) || ctx.headcountRows.get(`${positionId}|`) || null;
}

// 平常的需求人數（排序、週一週二進貨保底用）
function normalHeadcount(ctx, positionId, slot) {
  const row = headcountRow(ctx, positionId, slot);
  return row ? row.headcount : 0;
}

// extraHeadcount 參數保留原本的呼叫順序；人數改成直接讀設定的出貨優先日人數
function baseTarget(position, ctx, isPriority, extraHeadcount, date, slot) {
  const row = headcountRow(ctx, position.id, slot);
  if (!row) return 0;
  const dayColumn = date ? WEEKDAY_HEADCOUNT_COLUMNS[getWeekdayIndex(date)] : null;
  const base = dayColumn && row[dayColumn] != null ? row[dayColumn] : row.headcount;
  let target = base;
  // 出貨優先日照設定的人數（當天又是出貨優先日時取較多的）；第十六、十七次補充決議：
  // 連假後第 2 個出貨優先日（沒有其他理由時）無包裝出貨、出箱貨不加人，維持平常／當天的人數
  const secondDayOnly =
    SECOND_DAY_NO_EXTRA.includes(position.name) && !!date && !isPriorityShippingDay(date, ctx.specialDates).fullExtra;
  if (isPriority && row.priority_headcount != null && !secondDayOnly) target = Math.max(base, row.priority_headcount);
  // 硬性上限：不管基準人數、出貨優先日加人加到多少，target 本身就先鉏到上限，
  // 後面所有 fillPosition / flex 補人的流程都是照 target 填，天生就不會超過
  if (position.max_headcount != null) target = Math.min(target, position.max_headcount);
  return target;
}

// ----------------------------------------------------------------------------
// 十二、印訂單輪排（票2 決議第七條）
//
// 正職 3 天：週一、週六固定，「第 3 天」照第十二次補充決議選（見下方 thirdDay）
// PT 3 天：剩下 3 天，在「印訂單三級」的 PT 之間輪，原則是「上週拿 2 天的人這週拿 1 天」
// ----------------------------------------------------------------------------

function computePrinterRotation(input, ctx) {
  const weekDates = getWeekDates(input.weekStart).slice(0, 6); // 一～六
  const printerPosition = ctx.positions.find((p) => p.name === "印訂單");
  const priorityInfoByDate = new Map(weekDates.map((d) => [d, isPriorityShippingDay(d, ctx.specialDates)]));

  // 正職的 3 天（印訂單目前沒有性別限制，但輪排一樣先過性別檢查，之後有限制也不會排錯）
  const fullTimePrinters = ctx.activeStaff.filter(
    (s) =>
      s.employment_type === "正職" &&
      positionAllowed(s, printerPosition) &&
      getLevel(s.id, printerPosition.id, ctx.abilities) >= 2
  );
  const monday = weekDates[0];
  const saturday = weekDates[5];
  const ptPrinters = ctx.activeStaff.filter(
    (s) => s.employment_type === "PT" && positionAllowed(s, printerPosition) && getLevel(s.id, printerPosition.id, ctx.abilities) === 3
  );

  // 手動鎖定的印訂單格子（第三次補充決議：鎖定的格子要算進印訂單輪排）：
  // 那天的印單人就是鎖定的人，輪排不再另外指派
  const lockedPrinterByDate = new Map();
  for (const r of ctx.scheduleRows) {
    if (r.source === "manual" && r.position_id === printerPosition.id && r.priority === 1 && !lockedPrinterByDate.has(r.date)) {
      lockedPrinterByDate.set(r.date, r.pt_id);
    }
  }

  // 正職印單的「第三天」（第十二次補充決議，第十三次修正）
  //   1. 當週週二～週五有出貨優先日 → 選出貨優先日（有好幾天時選最早）
  //   2. 沒有 → 週二～週五裡如果有「沒有任何會印單的 PT 可上班」的日子（看當天的可上班登記：
  //      印訂單三級、平日有納入自動排班的 PT，沒有一位兩個「出訂單前」時段都能上班），那天一定要有人印，
  //      由王瀞玉印，算她的第三天；符合的不只一天選最早
  //   3. 都沒有 → 週二～週五全部照 PT 輪排印，不留空；整週只跳一條「本週正職第三天請手動指定」
  const priorityWeekday = weekDates
    .slice(1, 5) // 二～五
    .find((d) => priorityInfoByDate.get(d).isPriority);
  const registeredFor = (s, d, slot) => {
    const a = getAvailability(s.id, d, ctx.availability);
    return !a || isAvailableForSlot(a.range, slot); // 沒登記照既有規則視為全天可上班
  };
  const working = (d) => isWorkingDay(d, ctx.specialDates);
  const noPtPrinterDays = weekDates
    .slice(1, 5)
    .filter(
      (d) =>
        working(d) &&
        !ptPrinters.some(
          (s) => s.auto_schedule_weekdays !== false && registeredFor(s, d, "上午出訂單前") && registeredFor(s, d, "下午出訂單前")
        )
    );
  const thirdDay = priorityWeekday || noPtPrinterDays[0] || null;
  const thirdDayReason = priorityWeekday ? "出貨優先日" : thirdDay ? "沒有會印單的 PT 可上班" : null;
  if (!thirdDay) {
    ctx.warnings.push({
      type: "manual",
      date: input.weekStart,
      message: "本週正職第三天請手動指定（本週週二～週五沒有出貨優先日，每天也都有會印單的 PT 可上班；週二～週五先照 PT 輪排印單）",
    });
  }
  // 第十四次補充決議：國定假日完全不排班。週一是國定假日 → 王瀞玉週一不印單，也不另外改到別天
  if (!working(monday)) {
    ctx.warnings.push({
      type: "info",
      date: monday,
      message: `${monday}（週一）是國定假日，週一不排班，正職週一印單這週取消（不另外改到別天）`,
    });
  }
  // 平日的正職印單日（週一、第 3 天）固定由 input.weekdayFtPrinterId 指定的正職負責
  // （第七次補充決議：王瀞玉）。她當天請假或沒空時，resolvePrinterForDate 會照原本的
  // 規則找其他符合資格的人頂上並留下提醒。沒有指定（或指定的人不會印單）才退回舊做法：
  // 印單三級的正職裡用姓名排序挑第一位。
  const fixedWeekdayPrinter = fullTimePrinters.find((s) => s.id === input.weekdayFtPrinterId) || null;

  function pickFullTimePrinter(date) {
    if (lockedPrinterByDate.has(date)) return lockedPrinterByDate.get(date);
    if (!isSaturday(date) && fixedWeekdayPrinter) return fixedWeekdayPrinter.id;
    // 週六印單的正職必須是能上週六的人（第三次補充決議：can_work_saturday）
    const eligible = isSaturday(date) ? fullTimePrinters.filter(canWorkSaturday) : fullTimePrinters;
    const level3 = eligible.filter((s) => getLevel(s.id, printerPosition.id, ctx.abilities) === 3);
    const pool = level3.length > 0 ? level3 : eligible;
    if (pool.length === 0) {
      ctx.warnings.push({
        type: "info",
        date,
        message: `${date} 找不到任何正職可以印訂單（三級或二級），印訂單崗位需要人工調整`,
      });
      return null;
    }
    // 沒有指定固定印單正職時的退路：姓名排序挑第一位，讓結果每次都一樣
    return [...pool].sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"))[0].id;
  }

  // 正職印單 3 天的分法（第七次補充決議）：
  //   - 週六：由當週輪到上週六的正職印——在能上週六、會印單的正職（王瀞玉、許庭瑄）之間
  //     輪流，離上次上週六最久的先；同樣久時，印單三級優先，再用姓名。輪到的人週六沒空，
  //     就換下一位（週六最先排，這時還沒有任何平日指派，所以只看請假跟手動鎖定）。
  //   - 週一、第 3 天（出貨優先日或沒有會印單的 PT 可上班的那天）：固定由王瀞玉印（weekdayFtPrinterId）。
  //   所以同一週的週六印單者，可能跟週一／第 3 天不同人。
  function pickSaturdayFullTime() {
    if (lockedPrinterByDate.has(saturday)) return lockedPrinterByDate.get(saturday);
    const candidates = fullTimePrinters.filter(canWorkSaturday);
    const order = [...candidates].sort((a, b) => {
      const la = ctx.lastSaturday.get(a.id) || "";
      const lb = ctx.lastSaturday.get(b.id) || "";
      if (la !== lb) return la < lb ? -1 : 1;
      const lv = getLevel(b.id, printerPosition.id, ctx.abilities) - getLevel(a.id, printerPosition.id, ctx.abilities);
      if (lv !== 0) return lv;
      return a.name.localeCompare(b.name, "zh-Hant");
    });
    const usable = order.find((s) => printerIsUsable(s.id, s, saturday, ctx));
    const chosen = usable || order[0] || null;
    ctx.saturdayRotation = {
      fullTime: order.map((s) => ({
        id: s.id,
        name: s.name,
        lastSaturday: ctx.lastSaturday.get(s.id) || null,
        status:
          chosen && s.id === chosen.id && usable
            ? "排入（輪到了，當天也印訂單）"
            : printerIsUsable(s.id, s, saturday, ctx)
            ? "沒輪到（另一位更久沒上週六）"
            : "週六請假／沒空",
        picked: !!(usable && s.id === usable.id),
      })),
    };
    if (!chosen) return pickFullTimePrinter(saturday);
    return chosen.id;
  }

  const assignments = new Map();
  if (working(monday)) assignments.set(monday, pickFullTimePrinter(monday));
  // 週六是國定假日：這週沒有週六班，週六正職輪流也不往前推（沒人上，下週照樣輪到同一位）
  if (working(saturday)) assignments.set(saturday, pickSaturdayFullTime());
  if (thirdDay) assignments.set(thirdDay, pickFullTimePrinter(thirdDay));

  // PT 的天數 = 剩下的平日（二～五，去掉第三天；沒有第三天就是 4 天）；被手動鎖定印單的日子直接照鎖定的人
  const ptDaysAll = weekDates.slice(1, 5).filter((d) => d !== thirdDay && working(d));
  for (const d of ptDaysAll) if (lockedPrinterByDate.has(d)) assignments.set(d, lockedPrinterByDate.get(d));
  const ptDays = ptDaysAll.filter((d) => !lockedPrinterByDate.has(d));
  const lockedPtPrinterDays = (ptId) => ptDaysAll.filter((d) => lockedPrinterByDate.get(d) === ptId).length;

  // 讀上週的 daily_schedule，算每個人上週印訂單排了幾天
  const lastWeekCounts = new Map(ptPrinters.map((s) => [s.id, 0]));
  for (const row of input.previousWeekSchedule || []) {
    if (row.position_id !== printerPosition.id && row.position_name !== "印訂單") continue;
    if (row.priority !== 1) continue;
    if (lastWeekCounts.has(row.pt_id)) {
      lastWeekCounts.set(row.pt_id, lastWeekCounts.get(row.pt_id) + 1);
    }
  }

  if (ptPrinters.length === 0) {
    ctx.warnings.push({
      type: "info",
      date: input.weekStart,
      message: "沒有任何 PT 達到印訂單三級，PT 的 3 個印訂單班次需要主管另外安排或加派訓練",
    });
  } else {
    // 上週拿的天數少（含完全沒上週資料、沒被排過的新人＝0 天）的人優先拿本週 2 天
    const sortedByLastWeek = [...ptPrinters].sort((a, b) => {
      const diff = (lastWeekCounts.get(a.id) || 0) - (lastWeekCounts.get(b.id) || 0);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, "zh-Hant");
    });

    const primary = sortedByLastWeek[0];
    const secondary = sortedByLastWeek.length > 1 ? sortedByLastWeek[1] : null;

    if (!secondary) {
      ctx.warnings.push({
        type: "info",
        date: input.weekStart,
        message: `印訂單三級的 PT 只有 ${primary.name} 一位，本週 3 天印訂單班只能由同一人連續負擔，建議安排第 2 人受訓`,
      });
      for (const d of ptDays) assignments.set(d, primary.id);
    } else {
      // primary 拿 2 天、secondary 拿 1 天；已經被手動鎖定印單的天數先扣掉。
      // 沒有正職第三天的週，PT 要印週二～週五 4 天：前 3 天照 2＋1，多出來的第 4 天給 secondary
      // （變成 2＋2，不讓同一人印 3 天；這一天通常就是 Cynthia 要手動改給正職的那天）
      const queue = [
        ...Array(Math.max(0, 2 - lockedPtPrinterDays(primary.id))).fill(primary.id),
        ...Array(Math.max(0, 1 - lockedPtPrinterDays(secondary.id))).fill(secondary.id),
        ...(thirdDay ? [] : [secondary.id]),
      ];
      ptDays.forEach((d, i) => assignments.set(d, queue[i] || primary.id));
    }
  }

  return { assignments, thirdDay, thirdDayReason, priorityInfoByDate };
}

// computePrinterRotation 是在「一週開始前」一次決定好輪排名單的純函式，不知道排班
// 過程中途誰已經用掉幾天。但實際指派要逐天進行時，輪到的人可能在那天之前，已經因為
// 一般出貨/進貨的指派用完 4 天上限（例如同時又被排了很多撿貨/包裝班）。
// 這個函式在真正要落地指派印訂單那一天，重新確認一次：輪到的人還有名額嗎？
// 沒有的話，從其他印訂單合格的人裡面找一個還沒到上限的頂上，都找不到才留空+警告。
function printerIsUsable(ptId, staffRow, date, ctx) {
  if (!isUnderWeeklyCap(ptId, staffRow, ctx, date)) return false;
  // 印訂單要同時顧到上午、下午兩個「出訂單前」時段，兩個都要能上班才算
  return (
    isAvailableForSlotToday(ptId, date, "上午出訂單前", ctx) && isAvailableForSlotToday(ptId, date, "下午出訂單前", ctx)
  );
}

function resolvePrinterForDate(rotation, date, ctx) {
  const candidateId = rotation.assignments.get(date);
  if (!candidateId) return null;
  const staffRow = ctx.activeStaff.find((s) => s.id === candidateId);
  if (!staffRow) return null;
  const printerPosition = ctx.positions.find((p) => p.name === "印訂單");
  const lockedHere = ctx.scheduleRows.some(
    (r) => r.source === "manual" && r.date === date && r.pt_id === candidateId && r.position_id === printerPosition.id
  );
  if (lockedHere) return candidateId; // 手動鎖定的印單人不重新檢查，違規的話 validateLockedRows 已經標出來
  if (printerIsUsable(candidateId, staffRow, date, ctx)) return candidateId;

  // 週六的印單人一定要是能上週六的正職（票2決議第八條＋第三次補充決議）
  const saturdayOk = (s) => !isSaturday(date) || (s.employment_type === "正職" && canWorkSaturday(s));
  // 頂上的人兩個「出訂單前」時段都不能已經有工作（這時只有手動鎖定的格子）。任務每天最後才排，
  // 印單是主要工作：頂印單的人如果剛好是那個時段固定任務的指定人員，任務就跳過；所以沒有固定任務
  // 的人優先，免得為了頂印單又讓固定任務少一個人
  const freeForPrinting = (s) => !isAssignedThisSlot(ctx, date, "上午出訂單前", s.id) && !isAssignedThisSlot(ctx, date, "下午出訂單前", s.id);
  const fullyFree = (s) => !isTemplatePerson(ctx, s.id, date, "上午出訂單前") && !isTemplatePerson(ctx, s.id, date, "下午出訂單前");
  const altCandidates = ctx.activeStaff.filter(
    (s) =>
      s.id !== candidateId &&
      saturdayOk(s) &&
      freeForPrinting(s) &&
      positionAllowed(s, printerPosition) &&
      getLevel(s.id, printerPosition.id, ctx.abilities) >= 2 &&
      printerIsUsable(s.id, s, date, ctx)
  );
  if (altCandidates.length > 0) {
    const alt = [...altCandidates].sort(
      (a, b) => (fullyFree(a) ? 0 : 1) - (fullyFree(b) ? 0 : 1) || a.name.localeCompare(b.name, "zh-Hant")
    )[0];
    ctx.warnings.push({
      type: "info",
      date,
      message: `${date} 原本輪排到 ${staffRow.name} 印訂單，但當天請假或已達本週天數上限，改由 ${alt.name} 頂上`,
    });
    return alt.id;
  }
  ctx.warnings.push({
    type: "shortage",
    date,
    message: `${date} 印訂單：輪排到的 ${staffRow.name} 當天請假或已達本週天數上限，且找不到其他符合資格的人，印訂單需要人工排`,
  });
  return null;
}

// ----------------------------------------------------------------------------
// 十三、備援（第二順位）指派（票2 決議第九條＋票1 第四次補充決議）
//
// 備援一定在「同一個時段」：先做第一任務，做完才做備援。所以備援崗位必須是這個
// 時段本來就有開的崗位（position_slot_map）；這個時段沒開的崗位不能當備援，直接
// 不產生備援列（例如印訂單在「出訂單前」，包裝只開在「出訂單後」，就不能互為備援）。
// 不納入自動排班的崗位（處理退貨等）不在 positionById 裡，也一律不會被當成備援。
//
// 第五次補充決議：
//   - 備援也要過性別限制
//   - 備援佔 max_headcount：第一任務＋備援合計不能超過上限（包裝 4 人）。第一任務已經
//     4 人就不再排備援；只剩 N 個位子時，從符合資格的人裡挑 N 位：三級優先，同級再照
//     rankCandidates（三級崗位多的優先 → 本週上班天數少的優先 → 姓名）
// ----------------------------------------------------------------------------

function assignBackups(ctx, date, slot) {
  const primariesThisSlot = ctx.scheduleRows.filter(
    (r) => r.date === date && r.slot === slot && r.priority === 1
  );

  // 依「要支援哪個備援崗位」分組，同一個備援崗位的人一起排序、一起分剩下的位子
  const candidatesByBackup = new Map();
  for (const row of primariesThisSlot) {
    const position = ctx.positionById.get(row.position_id);
    if (!position || !position.default_backup_position_id) continue;
    const backupPosition = ctx.positionById.get(position.default_backup_position_id);
    if (!backupPosition) continue;
    if (!(ctx.slotsForPosition.get(backupPosition.id) || []).includes(slot)) continue;
    if (!positionAllowedById(ctx, row.pt_id, backupPosition)) continue;
    if (getLevel(row.pt_id, backupPosition.id, ctx.abilities) < 2) continue;
    // 平日不自動排的人就算被手動鎖在撿貨，也不自動幫她加備援
    if (!autoScheduleOk(ctx.activeStaff.find((s) => s.id === row.pt_id), date)) continue;
    // 這個時段已經有手動鎖定的備援，就照手動的，不再自動加第二個備援
    if (ctx.scheduleRows.some((r) => r.date === date && r.slot === slot && r.pt_id === row.pt_id && r.priority === 2)) continue;
    if (!candidatesByBackup.has(backupPosition.id)) candidatesByBackup.set(backupPosition.id, []);
    candidatesByBackup.get(backupPosition.id).push(row.pt_id);
  }

  for (const [backupId, ptIds] of candidatesByBackup) {
    const backupPosition = ctx.positionById.get(backupId);
    const groupIds = backupPosition.group === GROUP_SHIPPING ? ctx.shippingPositionIds : ctx.inboundPositionIds;
    const ranked = rankCandidates(ptIds, ctx, groupIds);
    const level3 = ranked.filter((id) => getLevel(id, backupId, ctx.abilities) === 3);
    const level2 = ranked.filter((id) => getLevel(id, backupId, ctx.abilities) === 2);

    for (const ptId of level3) {
      if (!hasCapacity(ctx, date, slot, backupPosition)) break;
      commitAssignment(ctx, date, slot, backupPosition, ptId, 2);
    }
    // 二級要「這個備援崗位、這個時段」已經有一位三級的人（不論是第一或第二任務）才能排；
    // 不符合能力規則、或位子已滿就留空，不產生任何列，也不算警告（票2決議：不符合時留空）
    const hasLevel3InBackup = () =>
      ctx.scheduleRows.some(
        (r) => r.date === date && r.slot === slot && r.position_id === backupId && getLevel(r.pt_id, backupId, ctx.abilities) === 3
      );
    for (const ptId of level2) {
      if (!hasCapacity(ctx, date, slot, backupPosition)) break;
      if (hasLevel3InBackup()) commitAssignment(ctx, date, slot, backupPosition, ptId, 2);
    }
  }

  assignNoPackBackups(ctx, date, slot, primariesThisSlot);
}

// 平日下午無包裝出貨的人都排備援（2026-11-19）：撿貨、包裝哪邊人少（第一任務＋備援）放哪邊，一樣多放撿貨。
// 撿貨的人備援包裝已經先排了，所以通常會落在撿貨
const NO_PACK_BACKUP_CHOICES = ["撿貨", "包裝"];
function assignNoPackBackups(ctx, date, slot, primariesThisSlot) {
  const noPack = ctx.positions.find((p) => p.name === "無包裝出貨");
  const choices = NO_PACK_BACKUP_CHOICES.map((n) => ctx.positions.find((p) => p.name === n)).filter(
    (p) => p && (ctx.slotsForPosition.get(p.id) || []).includes(slot)
  );
  if (!noPack || choices.length === 0) return;
  const ptIds = primariesThisSlot
    .filter((r) => r.position_id === noPack.id)
    .map((r) => r.pt_id)
    .filter((id) => autoScheduleOk(ctx.activeStaff.find((s) => s.id === id), date));
  const rowsIn = (p) => ctx.scheduleRows.filter((r) => r.date === date && r.slot === slot && r.position_id === p.id);
  const ranked = rankCandidates(ptIds, ctx, ctx.shippingPositionIds);
  const bestLevel = (id) => Math.max(...choices.map((p) => getLevel(id, p.id, ctx.abilities)));
  for (const ptId of [...ranked.filter((id) => bestLevel(id) === 3), ...ranked.filter((id) => bestLevel(id) !== 3)]) {
    if (ctx.scheduleRows.some((r) => r.date === date && r.slot === slot && r.pt_id === ptId && r.priority === 2)) continue;
    const options = choices
      .filter((p) => {
        const level = getLevel(ptId, p.id, ctx.abilities);
        if (!positionAllowedById(ctx, ptId, p) || !hasCapacity(ctx, date, slot, p)) return false;
        return level === 3 || (level === 2 && rowsIn(p).some((r) => getLevel(r.pt_id, p.id, ctx.abilities) === 3));
      })
      .sort((a, b) => rowsIn(a).length - rowsIn(b).length);
    if (options.length > 0) commitAssignment(ctx, date, slot, options[0], ptId, 2);
  }
}

// ----------------------------------------------------------------------------
// 十四、單一時段的指派流程（平日，週一～週五）
//
// 【開放判斷 #3】週三～週五人手不足時「兩邊平均分攤」，缺口是奇數時怎麼辦？
// 決定：出貨組拿 ceil(可用人力/2)，進貨組拿剩下的（floor）。理由：出貨有外部
// 收件車/快遞取貨的截止時間壓力，缺人直接影響當天能不能出貨；進貨處理相對有
// 彈性，稍微延後到明天通常不會立刻出事。如果其中一組缺口本身小、分不到那麼多
// 可用人力也用不完，剩下的人力會補給另一組，不會讓人平白閒置。
// ----------------------------------------------------------------------------

// 非出貨時段：出貨崗位只開在出訂單後，其他三個時段只有印訂單（出訂單前）跟處理進貨
const NON_SHIPPING_SLOTS = ["上午出訂單前", "下午出訂單前", "出貨完成後"];

// 進貨組以半天為單位（2026-10-25）：支援出貨只在上午，上午出訂單前也寫同一個出貨崗位（見 alignInboundSupport），
// 下午三個時段（含出貨完成後）都做進貨
const INBOUND_SUPPORT_SLOT = "上午出訂單後";

// 平日進貨組支援出貨：只在上午出訂單後，而且人員沒有勾「出貨優先日不支援出貨」（2026-10-31）
function inboundSupportSlotOk(staffRow, position, slot) {
  if (!staffRow || staffRow.primary_group !== GROUP_INBOUND || position.group !== GROUP_SHIPPING) return true;
  return slot === INBOUND_SUPPORT_SLOT && !staffRow.skip_priority_shipping_support;
}

// 第九次補充決議：出貨組正職只自動排「出貨工作」（出訂單後的出貨崗位＋印訂單）；處理進貨、
// 處理退貨等出貨以外的工作，全部由 Cynthia 手動安排。這條看的是「出貨組＋正職」，不是看名字：
// 進貨組的正職（連陳軒）照進貨組規則自動排處理進貨，出貨優先日才支援出貨。
function isShippingOnlyFullTime(staffRow) {
  return !!staffRow && staffRow.employment_type === "正職" && staffRow.primary_group === GROUP_SHIPPING;
}

// 第九次補充決議：同一個時段裡，「能排的人越少的崗位越先排」（取代第六次的「有性別限制的先排」，
// 出箱貨只有男生能做，自然會排在前面）。
// 「能排的人」＝目前候選池裡、這個時段還沒有第一任務、性別符合、能力符合的人：三級直接算；
// 二級要這個崗位這個時段已經有三級的人、或候選池裡有三級的人可以先排進去，才算。
// 候選池本身已經過濾過當天可上班、PT 4 天上限、主要組別。
// 【做法】每補滿（或補到沒人可補）一個崗位就重新算一次剩下崗位的人數，再挑最少的下一個；
// 同樣少時照原本的順序：有性別限制的崗位先（第六次的做法，例如只剩李睿懷一人時，出箱貨、
// 撿貨、包裝都只有他 1 人能排，要先給只有男生能做的出箱貨），再來基準人數多的先，最後照崗位清單順序。
function placeableCount(ctx, date, slot, position, pool) {
  const free = pool.filter((id) => !isAssignedThisSlot(ctx, date, slot, id) && positionAllowedById(ctx, id, position));
  const level3 = free.filter((id) => getLevel(id, position.id, ctx.abilities) === 3);
  const level3Present = ctx.scheduleRows.some(
    (r) => r.date === date && r.slot === slot && r.position_id === position.id && getLevel(r.pt_id, position.id, ctx.abilities) === 3
  );
  const level2 = level3.length > 0 || level3Present ? free.filter((id) => getLevel(id, position.id, ctx.abilities) === 2) : [];
  return level3.length + level2.length;
}

// 依「能排的人越少越先」把一組崗位補到目標人數；allowance＝這個候選池最多能補幾人（平均分攤用，
// 不限就傳 Infinity）。回傳實際補進去的人數。每個崗位的「能排人數」記到 ctx.fillTrace（驗證用）。
//
// firstPersonPass＝true 時（出貨崗位用）分兩輪：
//   第一輪：每個崗位先只補到 1 人（目標本來就是 0 的不補）——落實既有的硬性規則「每個出貨崗位
//           （平日、在它適用的時段）至少要排到 1 人」：人不夠時，先讓每個出貨崗位各有 1 人，
//           不會讓某個崗位先補滿 3 人、其他崗位 0 人（例如真實基準下的週五只剩 3 位正職）
//   第二輪：再照原本的方式補到目標人數
// 兩輪裡誰先補，都照「能排的人越少越先」；優先人選、整週先規劃、能力／性別／組別／上限規則不變。
//
// 第十二次補充決議：第一輪跟第二輪中間多一輪「優先排滿」（trace 的 round＝1.5）——
// positions.fill_first＝true 的崗位（目前只有無包裝出貨）先補到完整目標人數，剩下的人
// 再照第二輪排撿貨、包裝等。整週先規劃排好的格子（出箱貨）一樣算已經排到的人。
function fillByScarcity(ctx, date, slot, positions, targets, pool, groupPositionIds, allowance, stage, firstPersonPass) {
  if (!firstPersonPass) return fillByScarcityRound(ctx, date, slot, positions, targets, pool, groupPositionIds, allowance, stage, 2);
  const firstTargets = new Map(positions.map((p) => [p.id, Math.min(1, targets.get(p.id) || 0)]));
  let added = fillByScarcityRound(ctx, date, slot, positions, firstTargets, pool, groupPositionIds, allowance, stage, 1);
  const fillFirst = positions.filter((p) => p.fill_first === true);
  if (fillFirst.length > 0) {
    added += fillByScarcityRound(ctx, date, slot, fillFirst, targets, pool, groupPositionIds, allowance - added, stage, 1.5);
  }
  return added + fillByScarcityRound(ctx, date, slot, positions, targets, pool, groupPositionIds, allowance - added, stage, 2);
}

// 「整體會做的人」：在職、這天有納入自動排班、這個崗位三級、性別符合的人數（不看今天有沒有空），
// 用來比較崗位本身有多難找人
function capableCount(ctx, position, date) {
  return ctx.activeStaff.filter(
    (s) => autoScheduleOk(s, date) && positionAllowed(s, position) && getLevel(s.id, position.id, ctx.abilities) === 3
  ).length;
}

function fillByScarcityRound(ctx, date, slot, positions, targets, pool, groupPositionIds, allowance, stage, round) {
  let remainingAllowance = allowance;
  let totalAdded = 0;
  const remaining = positions.filter((p) => (targets.get(p.id) || 0) > currentPriorityCount(ctx, date, slot, p.id));
  let order = 0;
  while (remaining.length > 0 && remainingAllowance > 0) {
    const scored = remaining.map((p, i) => ({ p, i, n: placeableCount(ctx, date, slot, p, pool), capable: capableCount(ctx, p, date) }));
    scored.sort(
      (a, b) =>
        a.n - b.n ||
        // 第十三次補充決議：第一輪（各崗位先 1 人）同樣少時，整體會做的人越少的崗位先拿到人
        // （例如人只夠 2 個崗位時，無包裝出貨比撿貨、包裝先排）
        (round === 1 ? a.capable - b.capable : 0) ||
        (b.p.gender_restriction ? 1 : 0) - (a.p.gender_restriction ? 1 : 0) ||
        normalHeadcount(ctx, b.p.id, slot) - normalHeadcount(ctx, a.p.id, slot) ||
        a.i - b.i
    );
    const { p, n } = scored[0];
    remaining.splice(remaining.indexOf(p), 1);
    const traceEntry = {
      date,
      slot,
      stage,
      round,
      order: order++,
      positionId: p.id,
      candidates: n,
      // 挑這個崗位的當下，其他還沒排的崗位各有幾人能排（驗證「越少越先」用）
      remainingCounts: Object.fromEntries(scored.map((x) => [x.p.id, x.n])),
      assigned: [], // 這一步實際排進去的人
    };
    ctx.fillTrace.push(traceEntry);
    const filled = currentPriorityCount(ctx, date, slot, p.id);
    const want = Math.min((targets.get(p.id) || 0) - filled, remainingAllowance);
    if (want <= 0) continue;
    const before = ctx.scheduleRows.length;
    const added = fillPosition(ctx, date, slot, p, filled + want, pool, groupPositionIds);
    traceEntry.assigned = ctx.scheduleRows.slice(before).filter((r) => r.priority === 1).map((r) => r.pt_id);
    remainingAllowance -= added;
    totalAdded += added;
  }
  return totalAdded;
}

function assignSlot(ctx, date, slot, isPriority, extraHeadcount, skipPositionIds) {
  const skip = skipPositionIds || new Set();
  const allActivePositions = ctx.positions.filter(
    (p) => (ctx.slotsForPosition.get(p.id) || []).includes(slot) && !skip.has(p.id)
  );
  const shippingPositions = allActivePositions.filter((p) => p.group === GROUP_SHIPPING);
  const inboundPositions = allActivePositions.filter((p) => p.group === GROUP_INBOUND);

  const weekday = getWeekdayIndex(date); // 0=一...4=五
  const isMonTue = weekday === 0 || weekday === 1;

  // 目標人數：先算「理論基準」
  const shippingTargets = new Map(shippingPositions.map((p) => [p.id, baseTarget(p, ctx, isPriority, extraHeadcount, date, slot)]));
  let inboundTargets;
  if (!NON_SHIPPING_SLOTS.includes(slot)) {
    // 第十次補充決議：出訂單後時段的處理進貨不設人數（目標 0、不跳缺人提醒）。出貨崗位排完之後，
    // 進貨組的人跟還有空的 PT 才由 fillIdleInbound 補進處理進貨，出貨崗位永遠優先
    inboundTargets = new Map(inboundPositions.map((p) => [p.id, 0]));
  } else if (isMonTue) {
    // 週一週二：進貨保底 2 人，不是逐崗位基準人數加總
    inboundTargets = new Map(inboundPositions.map((p) => [p.id, 0]));
    let remaining = 2;
    // 優先滿足「處理進貨」，因為貨要先進來才有東西可處理；剩下名額再給團購訂單
    const sortedInbound = [...inboundPositions].sort((a, b) =>
      a.name === "處理進貨" ? -1 : b.name === "處理進貨" ? 1 : 0
    );
    for (const p of sortedInbound) {
      const want = Math.min(remaining, normalHeadcount(ctx, p.id, slot));
      inboundTargets.set(p.id, want);
      remaining -= want;
    }
  } else {
    inboundTargets = new Map(inboundPositions.map((p) => [p.id, baseTarget(p, ctx, isPriority, extraHeadcount, date, slot)]));
  }

  // step1：主要組別相符的人先填
  const shippingPrimaryPool = buildEligiblePool(
    shippingPositions.map((p) => p.id),
    date,
    slot,
    ctx,
    null
  ).filter((id) => ctx.activeStaff.find((s) => s.id === id).primary_group === GROUP_SHIPPING);

  fillByScarcity(ctx, date, slot, shippingPositions, shippingTargets, shippingPrimaryPool, ctx.shippingPositionIds, Infinity, "出貨組", true);

  const inboundPrimaryPool = buildEligiblePool(
    inboundPositions.map((p) => p.id),
    date,
    slot,
    ctx,
    null
  ).filter((id) => ctx.activeStaff.find((s) => s.id === id).primary_group === GROUP_INBOUND);

  fillByScarcity(ctx, date, slot, inboundPositions, inboundTargets, inboundPrimaryPool, ctx.inboundPositionIds, Infinity, "進貨組");

  // 算出兩邊還缺多少
  const shipGap = shippingPositions.reduce((sum, p) => {
    const filled = ctx.scheduleRows.filter(
      (r) => r.date === date && r.slot === slot && r.position_id === p.id && r.priority === 1
    ).length;
    return sum + Math.max(0, shippingTargets.get(p.id) - filled);
  }, 0);
  const inGap = inboundPositions.reduce((sum, p) => {
    const filled = ctx.scheduleRows.filter(
      (r) => r.date === date && r.slot === slot && r.position_id === p.id && r.priority === 1
    ).length;
    return sum + Math.max(0, inboundTargets.get(p.id) - filled);
  }, 0);

  // step2：出貨仍缺 → 進貨組的人補出貨缺口（出貨組的人用完了，才輪到進貨組支援）。
  // 進貨組 PT 每個平日上午都能支援出貨（2026-11-15），但出貨組優先：出貨組排滿了就不硬塞，上午改休假（2026-11-17，見 generateWeekSchedule）。
  // 進貨組正職照舊只有出貨優先日支援
  const shippingInboundCandidates = slot === INBOUND_SUPPORT_SLOT
    ? new Set(
        buildEligiblePool(shippingPositions.map((p) => p.id), date, slot, ctx, null).filter((id) => {
          const s = ctx.activeStaff.find((x) => x.id === id);
          return s.primary_group === GROUP_INBOUND && !s.skip_priority_shipping_support && (isPriority || s.employment_type === "PT");
        })
      )
    : new Set();
  // step3：進貨仍缺 → 排不進出貨崗位的出貨組 PT（第九次補充決議：出貨組正職不自動排處理進貨）。
  // 只找當天本來就要上班的人，不會為了處理進貨特地多叫一個 PT 來（2026-10-25：人數夠了就不多排）
  const inboundShippingCandidates = new Set(
    buildEligiblePool(inboundPositions.map((p) => p.id), date, slot, ctx, null).filter((id) => {
      const s = ctx.activeStaff.find((x) => x.id === id);
      return s.primary_group === GROUP_SHIPPING && s.employment_type === "PT" && workingOn(ctx, id, date);
    })
  );

  let shipAllocation = shipGap;
  let inAllocation = inGap;

  if (weekday >= 2 && weekday <= 4) {
    // 週三～週五才套用「平均分攤」；人力足夠時不用砍，直接照 step2/step3 全部補滿
    const combinedFlexSupply = new Set([...shippingInboundCandidates, ...inboundShippingCandidates]).size;
    const combinedGap = shipGap + inGap;
    if (shipGap > 0 && inGap > 0 && combinedFlexSupply < combinedGap) {
      // 只有「出貨、進貨兩邊都還缺人」且補不滿時，才需要平均分攤；
      // 只有一邊缺人的話，直接把可用的人力全部給那一邊就好，不用套分攤規則
      let shipTarget = Math.min(shipGap, Math.ceil(combinedFlexSupply / 2));
      let inTarget = Math.min(inGap, combinedFlexSupply - shipTarget);
      let used = shipTarget + inTarget;
      let leftover = combinedFlexSupply - used;
      if (leftover > 0) {
        const shipMore = Math.min(shipGap - shipTarget, leftover);
        shipTarget += shipMore;
        leftover -= shipMore;
        const inMore = Math.min(inGap - inTarget, leftover);
        inTarget += inMore;
      }
      shipAllocation = shipTarget;
      inAllocation = inTarget;

      ctx.warnings.push({
        type: "shortage",
        date,
        message: `${date} ${slot}：出貨、進貨兩邊人手都不足，依規則平均分攤可動用的人力（出貨最多補 ${shipAllocation} 人／缺 ${shipGap} 人，進貨最多補 ${inAllocation} 人／缺 ${inGap} 人；實際排不排得進去還要看能力是否符合，詳見下方各崗位缺口）`,
      });
    }
  }

  fillByScarcity(ctx, date, slot, shippingPositions, shippingTargets, [...shippingInboundCandidates], ctx.shippingPositionIds, shipAllocation, "出貨優先日進貨組支援", true);
  fillByScarcity(ctx, date, slot, inboundPositions, inboundTargets, [...inboundShippingCandidates], ctx.inboundPositionIds, inAllocation, "出貨組PT補進貨");

  // 填完之後，再檢查一次還有沒有真正排不出來的缺口（非週三～週五的人手不足，或分攤後仍然不夠）
  // 【補充決議】每個出貨崗位在它適用的時段裡至少要排到 1 人是硬性規則（只適用平日，
  // assignSlot 本來就只跑平日；週六走 assignSaturday 自己的 4 人規則）；這裡不用特別
  // 寫一條新判斷——只要該崗位的基準人數（target）設定正確（> 0），0 人自然就會落在
  // filled < target 的條件裡，照樣跳出「需要 X 人只排到 Y 人」的警示。
  for (const p of allActivePositions) {
    const filled = currentPriorityCount(ctx, date, slot, p.id);
    const targetMap = p.group === GROUP_SHIPPING ? shippingTargets : inboundTargets;
    const target = targetMap.get(p.id) || 0;
    ctx.slotTargets.set(`${date}|${slot}|${p.id}`, target);
    if (filled < target) {
      ctx.warnings.push({
        type: "shortage",
        date,
        message: `${date} ${slot} ${p.name}：需要 ${target} 人，只排到 ${filled} 人`,
        // 記下是哪一格：之後「非出貨時段補處理進貨」補滿了，就能把這條過時的提醒拿掉
        slot,
        positionId: p.id,
        target,
      });
    }
  }

  assignBackups(ctx, date, slot);
}


// ----------------------------------------------------------------------------
// 十五、週六特別處理（票2 決議第八條）
//
// daily_schedule.slot 怎麼填：用平日的時段，不使用「出貨完成後」。出訂單前只有正職印單；
// 正職跟 3 位 PT 的出貨崗位寫在上午、下午出訂單後（2026-10-30 改：原本 PT 整天四個時段都寫同一個崗位，
// 出訂單前會出現不存在的包裝、撿貨，Cynthia 決定出訂單前不排）。
// ----------------------------------------------------------------------------

const SATURDAY_SLOTS = ["上午出訂單前", "上午出訂單後", "下午出訂單前", "下午出訂單後"];
// 週六 3 人：1 正職＋B組（多）1 位＋A組（少）1 位（2026-11-21 Cynthia 決議，原本 1 正職＋B組 2 位＋A組 1 位）
const SATURDAY_PT_HIGH = 1;
const SATURDAY_PT_LOW = 1;
const SATURDAY_PT_COUNT = SATURDAY_PT_HIGH + SATURDAY_PT_LOW;

// ----------------------------------------------------------------------------
// 十五之〇、週六輪流（票1 第六次補充決議）
//
// 不要一直讓同一批人上週六：離上次上週六最久（或從來沒上過）的人優先，條件相同時
// 再用既有的挑人順序（rankCandidates：三級崗位多 → 本週天數少 → 姓名）。
// 「上次上週六」讀 input.pastSchedule（過去幾週的班表）＋ input.previousWeekSchedule。
// ----------------------------------------------------------------------------

function buildPositionHistory(input) {
  const map = new Map();
  for (const r of input.previousWeekSchedule || []) {
    if ((r.priority || 1) !== 1) continue;
    const key = `${r.pt_id}|${r.position_id}`;
    map.set(key, (map.get(key) || 0) + 1);
  }
  return map;
}

function buildLastSaturdayMap(input) {
  const map = new Map();
  for (const r of [...(input.pastSchedule || []), ...(input.previousWeekSchedule || [])]) {
    if (!r.date || !isSaturday(r.date) || (r.priority || 1) !== 1) continue;
    if (!map.has(r.pt_id) || map.get(r.pt_id) < r.date) map.set(r.pt_id, r.date);
  }
  return map;
}

function saturdayRotationOrder(ctx, ids) {
  const rankIndex = new Map(rankCandidates(ids, ctx, ctx.shippingPositionIds).map((id, i) => [id, i]));
  return [...ids].sort((a, b) => {
    const la = ctx.lastSaturday.get(a) || "";
    const lb = ctx.lastSaturday.get(b) || "";
    if (la !== lb) return la < lb ? -1 : 1; // 越久以前（"" = 從沒上過）越前面
    return rankIndex.get(a) - rankIndex.get(b);
  });
}

// 「人員組成優先於輪流」：PT 分成「多」「少」兩組（人員名單的週六設定，「多」＝三級崗位多的人），
// 再各自在組內輪流。沒設組別的 PT 當成「少」組
function splitSaturdayPtGroups(ctx) {
  const high = new Set(
    ctx.activeStaff.filter((s) => s.employment_type === "PT" && s.saturday_group === "多").map((s) => s.id)
  );
  return { high };
}

function assignSaturday(ctx, date, printerId) {
  const printerPosition = ctx.positions.find((p) => p.name === "印訂單");
  const pickingPosition = ctx.positions.find((p) => p.name === "撿貨");
  const packingPosition = ctx.positions.find((p) => p.name === "包裝");
  const noPackagePosition = ctx.positions.find((p) => p.name === "無包裝出貨");

  const saturdayPtPositions = [pickingPosition, packingPosition, noPackagePosition];

  // 手動鎖定的格子已經佔掉那個人那個時段，這裡只補他還空著的時段
  function commitIfFree(slot, position, ptId) {
    if (isAssignedThisSlot(ctx, date, slot, ptId)) return;
    // 「包裝」硬性上限 4 人，週六也不能破例——這個時段若包裝已經滿了（或性別不符），改排撿貨保底
    const staffRow = ctx.activeStaff.find((s) => s.id === ptId);
    const pos = [position, pickingPosition].find(
      (p) => positionAllowed(staffRow, p) && hasCapacity(ctx, date, slot, p) && !hasBackupHere(ctx, date, slot, ptId, p.id)
    );
    if (pos) commitAssignment(ctx, date, slot, pos, ptId, 1);
  }
  const staffById = (id) => ctx.activeStaff.find((s) => s.id === id);
  const crewIds = () =>
    new Set(ctx.scheduleRows.filter((r) => r.date === date && r.priority === 1).map((r) => r.pt_id));

  // 第三次補充決議：週六挑人一律「出貨組先、出貨組不夠才找進貨組」（不管是不是出貨優先日），
  // 固定不能上週六（can_work_saturday=false）的人完全不考慮
  const eligibleToday = (s) =>
    canWorkSaturday(s) &&
    isUnderWeeklyCap(s.id, s, ctx, date) &&
    isAvailableForSlotToday(s.id, date, SATURDAY_SLOTS[0], ctx) &&
    saturdayPtPositions.some((p) => getLevel(s.id, p.id, ctx.abilities) >= 2 && positionAllowed(s, p));

  // 正職：上午、下午出訂單前各印一次單（2026-10-25 確認，跟平日一樣），其他時段支援出貨崗位——
  // 支援哪個崗位等 PT 選好之後，跟 PT 一起分配，確保週六必排崗位都有人（第八次補充決議）
  if (printerId) {
    commitIfFree("上午出訂單前", printerPosition, printerId);
    commitIfFree("下午出訂單前", printerPosition, printerId);
  }
  const isFullTime = (id) => {
    const s = staffById(id);
    return !!s && s.employment_type === "正職";
  };
  let fullTimeId = [...crewIds()].find(isFullTime) || null; // 印單的正職，或被手動鎖定在週六的正職
  if (!fullTimeId) {
    // 【修正 2】印訂單輪排那天找不到可用的人，不代表週六就放棄湊正職——票2決議
    // 第八條／補充決議都說週六是「硬性」1 正職 + 3 PT，所以還是要盡量找一位當天
    // 可上班、有出貨能力的正職頂上（他當天不印單，整天支援出貨）
    const ftEligible = ctx.activeStaff.filter((s) => s.employment_type === "正職" && eligibleToday(s));
    const rotate = (list) => saturdayRotationOrder(ctx, list.map((s) => s.id)).map(staffById);
    const fallbackFullTime = [
      ...rotate(ftEligible.filter((s) => s.primary_group === GROUP_SHIPPING)),
      ...rotate(ftEligible.filter((s) => s.primary_group !== GROUP_SHIPPING)),
    ][0];
    if (fallbackFullTime) {
      fullTimeId = fallbackFullTime.id; // 支援哪個崗位，下面跟 PT 一起分配
      ctx.warnings.push({
        type: "info",
        date,
        message: `${date}（週六）印訂單輪排到的人當天不可用，改由 ${fallbackFullTime.name} 擔任當天的正職人力（整天支援出貨，不印訂單）`,
      });
    }
  }

  // PT（第六次補充決議）：先分「三級崗位多／少」兩群，各群內照週六輪流順序挑，
  // 維持 B組（多）1 位＋A組（少）1 位；已經在週六班底裡的 PT（例如被手動鎖定在週六）先算進各群名額。
  // 某一群出貨組不夠時，先用出貨組另一群補（出貨組優先於進貨組，第三次補充決議），
  // 出貨組全部不夠才找進貨組，而且缺哪一群就先從進貨組的那一群找。
  const { high } = splitSaturdayPtGroups(ctx);
  const crewNow = crewIds();
  const crewPts = [...crewNow].map(staffById).filter((s) => s && s.employment_type === "PT");
  const totalNeed = Math.max(0, SATURDAY_PT_COUNT - crewPts.length);
  const needHigh = Math.min(totalNeed, Math.max(0, SATURDAY_PT_HIGH - crewPts.filter((s) => high.has(s.id)).length));
  const needLow = Math.min(totalNeed - needHigh, Math.max(0, SATURDAY_PT_LOW - crewPts.filter((s) => !high.has(s.id)).length));
  const pool = ctx.activeStaff.filter((s) => s.employment_type === "PT" && !crewNow.has(s.id) && eligibleToday(s));
  const ordered = (list) => saturdayRotationOrder(ctx, list.map((s) => s.id)).map(staffById);
  const ship = pool.filter((s) => s.primary_group === GROUP_SHIPPING);
  const inbound = pool.filter((s) => s.primary_group !== GROUP_SHIPPING);
  const shipHigh = ordered(ship.filter((s) => high.has(s.id)));
  const shipLow = ordered(ship.filter((s) => !high.has(s.id)));
  const inbHigh = ordered(inbound.filter((s) => high.has(s.id)));
  const inbLow = ordered(inbound.filter((s) => !high.has(s.id)));

  const picked = []; // { s, reason }
  const take = (list, n, reason) => {
    for (const s of list) {
      if (n <= 0) break;
      if (picked.some((p) => p.s.id === s.id)) continue;
      picked.push({ s, reason });
      n--;
    }
    return n;
  };
  const shortHigh = take(shipHigh, needHigh, "三級崗位多・輪到了");
  const shortLow = take(shipLow, needLow, "三級崗位少・輪到了");
  let remaining = shortHigh + shortLow;
  remaining = take(ordered(ship), remaining, shortHigh > 0 ? "三級崗位多的人不夠，由出貨組三級崗位少的補" : "三級崗位少的人不夠，由出貨組三級崗位多的補");
  if (remaining > 0) take(shortHigh > 0 ? [...inbHigh, ...inbLow] : [...inbLow, ...inbHigh], remaining, "出貨組不夠，由進貨組補");
  const chosenPts = picked.map((p) => p.s);

  // 這週六怎麼挑人的說明：每位候選人的分群、上次上週六日期、有沒有被挑到、為什麼
  const ptStatus = (s) => {
    const p = picked.find((x) => x.s.id === s.id);
    if (p) return `排入（${p.reason}）`;
    if (crewNow.has(s.id)) return "已在週六班底（手動鎖定等）";
    if (!canWorkSaturday(s)) return "固定不能上週六";
    const avail = getAvailability(s.id, date, ctx.availability);
    if (avail && !isAvailableForSlot(avail.range, SATURDAY_SLOTS[0])) return `週六登記「${avail.range}」`;
    if (!isUnderWeeklyCap(s.id, s, ctx, date)) return "本週天數已滿";
    if (!saturdayPtPositions.some((p) => getLevel(s.id, p.id, ctx.abilities) >= 2 && positionAllowed(s, p))) return "沒有週六崗位的能力";
    if (s.primary_group !== GROUP_SHIPPING) return "進貨組：出貨組的人夠，不排";
    return "沒輪到（同群有人更久沒上週六，或名額已滿）";
  };
  ctx.saturdayRotation = {
    date,
    fullTime: ctx.saturdayRotation && ctx.saturdayRotation.fullTime ? ctx.saturdayRotation.fullTime : [],
    pt: saturdayRotationOrder(
      ctx,
      ctx.activeStaff.filter((s) => s.employment_type === "PT").map((s) => s.id)
    ).map(staffById).map((s) => ({
      id: s.id,
      name: s.name,
      primaryGroup: s.primary_group,
      abilityGroup: high.has(s.id) ? "三級崗位多" : "三級崗位少",
      level3Count: countLevel3(s.id, ctx.abilities, ctx.shippingPositionIds),
      lastSaturday: ctx.lastSaturday.get(s.id) || null,
      status: ptStatus(s),
      picked: chosenPts.some((c) => c.id === s.id),
    })),
  };

  const ptCrew = [
    ...chosenPts,
    ...[...crewNow].map(staffById).filter((s) => s && s.employment_type === "PT"),
  ];
  // 第八次補充決議：週六撿貨、包裝、無包裝出貨、印訂單都至少要 1 人（各自的時段內）。
  // 印訂單由正職在兩個出訂單前時段印；其他三個崗位在正職（印完後）＋3 位 PT 之間分配：
  // 先處理「能做的人最少」的崗位，從能做（三級、性別符合）的人裡挑「會做的必排崗位最少」的人
  // （保留彈性給後面的崗位），同樣時 PT 優先（正職還要印單），再照姓名。
  // 必排崗位都有人之後，其他人照原本做法排自己三級的崗位，沒有就排撿貨保底。
  const crewMembers = [];
  for (const s of [...(fullTimeId ? [staffById(fullTimeId)] : []), ...ptCrew]) {
    if (s && !crewMembers.some((m) => m.id === s.id)) crewMembers.push(s);
  }
  const canDo = (s, p) => positionAllowed(s, p) && getLevel(s.id, p.id, ctx.abilities) === 3;
  const mustCover = [noPackagePosition, packingPosition, pickingPosition];
  const roleOf = new Map();
  const coverOrder = [...mustCover].sort(
    (a, b) => crewMembers.filter((m) => canDo(m, a)).length - crewMembers.filter((m) => canDo(m, b)).length
  );
  for (const p of coverOrder) {
    const free = crewMembers.filter((m) => !roleOf.has(m.id) && canDo(m, p));
    if (free.length === 0) continue;
    free.sort(
      (a, b) =>
        mustCover.filter((q) => canDo(a, q)).length - mustCover.filter((q) => canDo(b, q)).length ||
        (a.employment_type === "PT" ? 0 : 1) - (b.employment_type === "PT" ? 0 : 1) ||
        a.name.localeCompare(b.name, "zh-Hant")
    );
    roleOf.set(free[0].id, p);
  }
  for (const m of crewMembers) {
    if (!roleOf.has(m.id)) roleOf.set(m.id, saturdayPtPositions.find((p) => canDo(m, p)) || pickingPosition);
    for (const slot of ["上午出訂單後", "下午出訂單後"]) commitIfFree(slot, roleOf.get(m.id), m.id);
  }

  for (const p of [printerPosition, pickingPosition, packingPosition, noPackagePosition]) {
    const ownSlots = ctx.slotsForPosition.get(p.id) || [];
    const covered = ctx.scheduleRows.some(
      (r) => r.date === date && r.priority === 1 && r.position_id === p.id && ownSlots.includes(r.slot)
    );
    if (!covered) {
      ctx.warnings.push({
        type: "shortage",
        date,
        message: `${date}（週六）必排崗位「${p.name}」沒有排到人（${ownSlots.join("／")}），需要人工調整`,
      });
    }
  }

  const inboundPicked = chosenPts.filter((s) => s.primary_group !== GROUP_SHIPPING);
  if (inboundPicked.length > 0) {
    ctx.warnings.push({
      type: "info",
      date,
      message: `${date}（週六）出貨組可上班的 PT 不夠，改由進貨組的 ${inboundPicked.map((s) => s.name).join("、")} 補上`,
    });
  }

  // 【修正 2】週六一定要湊滿 4 人（1 正職 + 3 PT）是硬性規則，湊不滿不能悄悄放著，
  // 草稿提醒裡要看得到明確的缺口（手動鎖定在週六的人也算進班底）
  const finalCrew = [...crewIds()].map(staffById).filter(Boolean);
  const ftCount = finalCrew.filter((s) => s.employment_type === "正職").length;
  const ptCount = finalCrew.filter((s) => s.employment_type === "PT").length;
  if (ftCount < 1 || ptCount < SATURDAY_PT_COUNT) {
    const parts = [];
    if (ftCount < 1) parts.push("正職 0/1 位");
    if (ptCount < SATURDAY_PT_COUNT) parts.push(`PT ${ptCount}/${SATURDAY_PT_COUNT} 位`);
    ctx.warnings.push({
      type: "shortage",
      date,
      message: `${date}（週六）人數沒有湊滿硬性規定的 ${1 + SATURDAY_PT_COUNT} 人（1 正職 + ${SATURDAY_PT_COUNT} PT），目前只排到 ${Math.min(ftCount, 1) + Math.min(ptCount, SATURDAY_PT_COUNT)} 人（${parts.join("、")}），需要人工調整`,
    });
  }
}

// ----------------------------------------------------------------------------
// 十五之一、【修正 1】正職一定要被排到工作崗位
//
// 票0規則二：「上工到下班，每個時段都要有工作」；補充決議再次強調「正職只要當天
// 有上班、沒請假，就一定要被排到工作，不能空著不排」。
//
// 問題根源：平常 assignSlot／assignSaturday 是按「目標人數（target）」在填，
// 填滿 target 就停手，不會特別保留名額給正職。而 rankCandidates 的排序裡有一條
// 「本週已經上班天數少的人優先」的 tie-break——這條本來是為了讓 PT 的工作量平均，
// 但正職本來就該每天上班、天數本來就會比較高，副作用是：到了週間，正職在候選池
// 裡的排名反而會被天數較少的 PT 擠到後面，如果當天 target 卡得比較緊，正職就可能
// 整天一個崗位都分不到，被誤判成「人力過剩」。
//
// 修法不是去動搖 PT 排序公平性那條規則，而是在每天的正常排班流程跑完之後，加一道
// 「保底檢查」：只要這個正職今天不是請假，且一整天完全沒被排進任何崗位，就直接
// 從他有能力（二級以上）又還有名額的崗位裡找位子塞進去（同時遵守包裝 4 人上限等
// 硬性上限），每個可上班的時段都補。真的連一個崗位都塞不進去（例如今天所有他會
// 的崗位全部滿額），才留下明確的警示，交給人工處理。
// ----------------------------------------------------------------------------

// 這個人是不是「進貨組、這天上午出訂單後在支援出貨」
function shipsInSlot(ctx, staffRow, date, slot) {
  return ctx.scheduleRows.some((r) => {
    if (r.date !== date || r.slot !== slot || r.pt_id !== staffRow.id || r.priority !== 1) return false;
    const p = ctx.allPositionById.get(r.position_id);
    return !!p && p.group === GROUP_SHIPPING;
  });
}

// 進貨組支援出貨時要留空、不排進貨的時段（避免「進貨 → 出貨」來回跑），這種空格不算漏排：
//   - 上午出訂單後在出貨 → 上午出訂單前留空（2026-10-25：那個時段也沒有出貨崗位）
//   - Cynthia 指定他上午、下午出訂單後都出貨 → 下午出訂單前也留空（2026-10-31）；出貨完成後照常回去進貨
function inboundSupportGap(ctx, staffRow, date, slot) {
  if (!staffRow || staffRow.primary_group !== GROUP_INBOUND) return false;
  if (slot === "上午出訂單前") return shipsInSlot(ctx, staffRow, date, "上午出訂單後");
  if (slot === "下午出訂單前") return shipsInSlot(ctx, staffRow, date, "上午出訂單後") && shipsInSlot(ctx, staffRow, date, "下午出訂單後");
  return false;
}

// 進貨組支援出貨時，留空的時段（inboundSupportGap）原本排在處理進貨的那一格拿掉，處理進貨因此不夠時照常提醒缺人
function alignInboundSupport(ctx, date) {
  const inbound = ctx.positions.find((p) => p.name === "處理進貨");
  for (const s of ctx.activeStaff) {
    for (const before of ["上午出訂單前", "下午出訂單前"]) {
      if (!inboundSupportGap(ctx, s, date, before)) continue;
      const current = ctx.scheduleRows.find((r) => r.date === date && r.slot === before && r.pt_id === s.id && r.priority === 1);
      if (!current || current.source !== "auto") continue;
      ctx.scheduleRows.splice(ctx.scheduleRows.indexOf(current), 1);
      ctx.assignedTodayBySlot.get(slotKey(date, before)).delete(s.id);
      if (!inbound) continue;
      const target = ctx.slotTargets.get(`${date}|${before}|${inbound.id}`) || 0;
      const filled = currentPriorityCount(ctx, date, before, inbound.id);
      if (filled < target && !ctx.warnings.some((w) => w.type === "shortage" && w.date === date && w.slot === before && w.positionId === inbound.id)) {
        ctx.warnings.push({
          type: "shortage",
          date,
          message: `${date} ${before} ${inbound.name}：需要 ${target} 人，只排到 ${filled} 人`,
          slot: before,
          positionId: inbound.id,
          target,
        });
      }
    }
  }
}

function ensureFullTimeWorked(ctx, date, slots, skipPositionIds, isPriority) {
  const skip = skipPositionIds || new Set();
  // 平日不自動排的正職（內勤）不適用「一定要上工」的保底，平日的工作由 Cynthia 手動指派
  const fullTimers = ctx.activeStaff.filter((s) => s.employment_type === "正職" && autoScheduleOk(s, date));

  for (const s of fullTimers) {
    const avail = getAvailability(s.id, date, ctx.availability);
    if (avail && avail.range === "全天休假") continue; // 請假，不受這條規則約束

    const hasAnyRowToday = ctx.scheduleRows.some((r) => r.date === date && r.pt_id === s.id && r.priority === 1);
    if (hasAnyRowToday) continue; // 正常流程已經排到工作，沒事
    if (!isUnderWeeklyCap(s.id, s, ctx, date)) continue; // 這週已經 5 天（例如手動排滿），不再多排
    // 固定任務（例如處理退貨）每天最後才排，但一樣算上工：會排到他的固定任務先算進來
    if (hasTemplateWork(ctx, s, date)) continue;

    let assignedAny = false;
    for (const slot of slots) {
      if (!isAvailableForSlotToday(s.id, date, slot, ctx)) continue;
      if (isAssignedThisSlot(ctx, date, slot, s.id)) continue;

      const candidatePositions = ctx.positions.filter(
        (p) =>
          !skip.has(p.id) &&
          (ctx.slotsForPosition.get(p.id) || []).includes(slot) &&
          getLevel(s.id, p.id, ctx.abilities) >= 2 &&
          positionAllowed(s, p) &&
          hasCapacity(ctx, date, slot, p) &&
          !hasBackupHere(ctx, date, slot, s.id, p.id) &&
          // 第九次補充決議：出貨組正職只用出貨工作（出貨崗位、印訂單）來滿足「一定要上工」
          !(isShippingOnlyFullTime(s) && p.group !== GROUP_SHIPPING) &&
          // 挑人順序 step2：進貨組的人只有出貨優先日才能排出貨崗位，保底檢查也不例外
          !(s.primary_group === GROUP_INBOUND && p.group === GROUP_SHIPPING && !isPriority) &&
          inboundSupportSlotOk(s, p, slot)
      );
      if (candidatePositions.length === 0) continue;

      // 同主要組別優先，其次不限組別；三級優先，二級要這個崗位這個時段已經有
      // 三級的人才能排（沿用既有能力規則）
      const sameGroupPool = candidatePositions.filter((p) => p.group === s.primary_group);
      const pool = sameGroupPool.length > 0 ? sameGroupPool : candidatePositions;

      let chosen = pool.find((p) => getLevel(s.id, p.id, ctx.abilities) === 3);
      if (!chosen) {
        chosen = pool.find((p) =>
          ctx.scheduleRows.some(
            (r) => r.date === date && r.slot === slot && r.position_id === p.id && getLevel(r.pt_id, p.id, ctx.abilities) === 3
          )
        );
      }
      if (!chosen) continue;

      commitAssignment(ctx, date, slot, chosen, s.id, 1);
      ctx.scheduleRows[ctx.scheduleRows.length - 1].mustWork = true; // 正職保底補進來的（驗證、比對用）
      assignedAny = true;
    }

    if (!assignedAny) {
      ctx.warnings.push({
        type: "shortage",
        date,
        message: `${date}：正職 ${s.name} 當天有上班，但找不到任何符合能力、還有名額的崗位可以排，違反「正職一定要上工」的規則，需要人工處理`,
      });
    }
  }
}

// ----------------------------------------------------------------------------
// 十五之二、沒事做的人補處理進貨（第八、九、十次補充決議）
//
// 每天正常排完（出貨崗位都排好）之後，每個有開處理進貨的時段（第十次起 5 個時段都開），
// 還沒有第一任務的人補去「處理進貨」，不設上限、不受處理進貨基準人數限制：
//   - PT（出貨組、進貨組都算）：只補「當天本來就有上班」的人（不會為了補處理進貨多排一天，
//     PT 4 天上限不受影響），並照當天可上班範圍（只上午／只下午）
//   - 進貨組正職（連陳軒）：照進貨組規則，當天有上班就補
//   - 出貨組正職不補（第九次補充決議：只自動排出貨工作，其他由 Cynthia 手動安排）
// 出訂單後時段的處理進貨本來就沒有人數目標（見 assignSlot），所以那兩個時段的處理進貨全部
// 是在這裡、出貨崗位排完之後才補的——不會為了湊進貨人數把人從出貨崗位拉走。
// 能力規則照舊：三級直接排，二級要這個時段處理進貨已經有三級的人才能排；真的排不進去的，
// 留一條「這個時段沒有工作（人力過剩）」提醒並寫出原因，由 Cynthia 手動安排。
// ----------------------------------------------------------------------------

function fillIdleInbound(ctx, date) {
  const inbound = ctx.positions.find((p) => p.name === "處理進貨");
  if (!inbound) return;
  const workingToday = new Set(
    ctx.scheduleRows.filter((r) => r.date === date && r.priority === 1).map((r) => r.pt_id)
  );
  const hasLevel3 = (slot) =>
    ctx.scheduleRows.some(
      (r) => r.date === date && r.slot === slot && r.position_id === inbound.id && getLevel(r.pt_id, inbound.id, ctx.abilities) === 3
    );

  for (const slot of SLOTS) {
    if (!(ctx.slotsForPosition.get(inbound.id) || []).includes(slot)) continue;
    const candidates = ctx.activeStaff.filter((s) => {
      if (isShippingOnlyFullTime(s)) return false;
      if (inboundSupportGap(ctx, s, date, slot)) return false;
      if (!autoScheduleOk(s, date)) return false;
      // 出貨組 PT 只補當天本來就有上班的人（不為進貨多叫人）；進貨組的 PT 進貨是本業，有空、天數還沒滿就排
      if (s.employment_type === "PT" && !workingToday.has(s.id)) {
        if (s.primary_group !== GROUP_INBOUND || !isUnderWeeklyCap(s.id, s, ctx, date)) return false;
        if (!isAvailableForSlotToday(s.id, date, slot, ctx)) return false;
      }
      if (s.employment_type !== "PT") {
        const a = getAvailability(s.id, date, ctx.availability);
        if (a && a.range === "全天休假") return false;
      }
      if (isAssignedThisSlot(ctx, date, slot, s.id) || hasBackupHere(ctx, date, slot, s.id, inbound.id)) return false;
      if (!positionAllowed(s, inbound)) return false;
      const avail = getAvailability(s.id, date, ctx.availability);
      if (avail && !isAvailableForSlot(avail.range, slot)) return false;
      return true;
    });
    const level3 = candidates.filter((s) => getLevel(s.id, inbound.id, ctx.abilities) === 3);
    const level2 = candidates.filter((s) => getLevel(s.id, inbound.id, ctx.abilities) === 2);
    for (const s of level3) commitAssignment(ctx, date, slot, inbound, s.id, 1);
    const unplaced = candidates.filter((s) => getLevel(s.id, inbound.id, ctx.abilities) < 2);
    for (const s of level2) {
      if (hasLevel3(slot)) commitAssignment(ctx, date, slot, inbound, s.id, 1);
      else unplaced.push(s);
    }
    for (const s of unplaced) {
      ctx.warnings.push({
        type: "surplus",
        date,
        slot,
        ptId: s.id,
        message: `${s.name} ${date}（週${WEEKDAY_NAMES[getWeekdayIndex(date)]}）${slot} 沒有工作（人力過剩）：處理進貨能力${getLevel(s.id, inbound.id, ctx.abilities) === 2 ? "是二級、這個時段沒有三級的同事陪同" : "是一級"}，排不進處理進貨，需要人工安排`,
      });
    }
  }

  // 補完之後，原本「處理進貨需要 X 人只排到 Y 人」如果已經補滿，就把那條過時的提醒拿掉
  ctx.warnings = ctx.warnings.filter(
    (w) => !(w.type === "shortage" && w.date === date && w.positionId === inbound.id && currentPriorityCount(ctx, date, w.slot, inbound.id) >= w.target)
  );
}

// ----------------------------------------------------------------------------
// 十六、人力過剩判斷（票2 決議第六條 step4）
// ----------------------------------------------------------------------------

function markSurplus(ctx, date) {
  const assignedToday = new Set(ctx.scheduleRows.filter((r) => r.date === date && r.priority === 1).map((r) => r.pt_id));

  // 時段層級的「人力過剩」（某人某時段沒有工作）只剩真的排不進任何工作的情況，由 fillIdleInbound
  // 產生（第十次補充決議：出訂單後有空的 PT 改排處理進貨，不再一律標人力過剩）。這裡只管整天沒排的人。
  for (const s of ctx.activeStaff) {
    if (assignedToday.has(s.id)) continue;
    // 平日不自動排的人，平日沒排到是當然的，不算人力過剩（第十一次補充決議）
    if (!autoScheduleOk(s, date)) continue;
    // 【修正 1】平日的正職不會落到「人力過剩」這個分類——規則是正職一定要上工，
    // ensureFullTimeWorked 已經處理過：排到了就不會進到這裡；真的排不進去，
    // 那邊也已經留下專屬的「需要人工處理」警示，這裡不用再重複講一次（而且講成
    // 「人力過剩」語意上也不對，那是指「有空的人沒事做」，不是「該上工卻排不進去」）。
    // 週六不適用這條跳過：週六本來就是固定 1 正職＋3 PT 的小隊（票2決議第八條），
    // 其他「這天也登記可上班、但沒被排進這 4 人小隊」的正職維持原本的提醒方式，
    // 不會被 ensureFullTimeWorked 強塞進去（那樣會破壞週六固定小隊的設計）。
    if (s.employment_type !== "PT" && !isSaturday(date)) continue;
    // 固定不能上週六的人，週六沒排到是當然的，不算人力過剩
    if (isSaturday(date) && !canWorkSaturday(s)) continue;
    const avail = getAvailability(s.id, date, ctx.availability);
    const isOff = avail && avail.range === "全天休假";
    if (isOff) continue;
    if (s.employment_type === "PT" && !isUnderWeeklyCap(s.id, s, ctx, date)) {
      // 已達本週 4 天上限，不算「人力過剩」（那是規則刻意排除，不是沒人要排他）
      // 但還是要明確告訴 Cynthia「這個人今天本來能上班，是被 4 天上限擋下來的」
      ctx.warnings.push({
        type: "info",
        date,
        message: `${date}：${s.name} 當天可上班，但本週已達 PT ${ptCap(ctx, s)} 天上限，依規則不排班`,
      });
      continue;
    }
    ctx.warnings.push({
      type: "surplus",
      date,
      message: `${date}：${s.name} 當天可上班但沒有被排進任何崗位（人力過剩）`,
    });
  }
}

// ----------------------------------------------------------------------------
// 十六之〇、正職一週最多 5 天（2026-10-24 補充決議）
//
// 週六排完之後，輪到週六、平日又都能上班的正職，系統先替他挑一天平日休假：避開他印單的日子、
// 手動鎖定的日子、出貨優先日，挑當天其他人最多的一天（同樣多挑比較晚的），草稿上會提醒、可以自己改。
// 做法是當成那天登記了「全天休假」，後面所有流程（含固定任務找代班）自然照請假處理。
// 補班的週由 Cynthia 手動排第 6 天：鎖定的格子照樣保留，只在提醒裡請她確認（validateFullTimeDays）。
// ----------------------------------------------------------------------------

function onLeave(ctx, ptId, date) {
  const a = getAvailability(ptId, date, ctx.availability);
  return !!a && a.range === "全天休假";
}

// 系統替他安排的休假：當成那天登記了「全天休假」（取代他原本登記的範圍，查詢只會找到第一列）
function markDayOff(ctx, ptId, date) {
  ctx.availability = ctx.availability.filter((a) => !(a.pt_id === ptId && a.date === date));
  ctx.availability.push({ pt_id: ptId, date, range: "全天休假", autoDayOff: true });
}

function planFullTimeDaysOff(ctx, weekdays, rotation, saturday) {
  for (const s of ctx.activeStaff) {
    if (s.employment_type !== "正職" || s.auto_schedule_weekdays === false) continue;
    const worksSaturday = ctx.scheduleRows.some((r) => r.date === saturday && r.pt_id === s.id && r.priority === 1);
    const potential = weekdays.filter((d) => !onLeave(ctx, s.id, d));
    let extra = (worksSaturday ? 1 : 0) + potential.length - FULL_TIME_MAX_DAYS;
    if (extra <= 0) continue;
    const locked = ctx.lockedDaysByPt.get(s.id) || new Set();
    const printing = new Set([...rotation.assignments].filter(([, id]) => id === s.id).map(([d]) => d));
    const othersAvailable = (d) =>
      ctx.activeStaff.filter((o) => o.id !== s.id && autoScheduleOk(o, d) && !onLeave(ctx, o.id, d)).length;
    const ranked = potential
      .filter((d) => !locked.has(d))
      .map((d) => ({
        d,
        avoid: (printing.has(d) ? 2 : 0) + (isPriorityShippingDay(d, ctx.specialDates).isPriority ? 1 : 0),
        others: othersAvailable(d),
      }))
      .sort((a, b) => a.avoid - b.avoid || b.others - a.others || (a.d < b.d ? 1 : -1));
    for (const { d } of ranked) {
      if (extra <= 0) break;
      markDayOff(ctx, s.id, d);
      extra--;
      ctx.warnings.push({
        type: "day_off",
        date: d,
        ptId: s.id,
        message: `正職 ${s.name} 本週有排週六，系統安排 ${d}（週${WEEKDAY_NAMES[getWeekdayIndex(d)]}）休假（正職一週最多 5 天），可以自己調整`,
      });
    }
  }
}

// PT 平日能上的天數比本週上限還多時（2026-10-25 補充決議），先替他挑好休哪幾天，讓每天人力平均：
// 不然從週一開始一天一天排，前幾天把大家的天數用完，週末前那幾天會突然缺一大堆人。
// 每次挑「預計上班人數」最多的那天，讓那天能休的 PT 裡最需要休的人休，讓每天人數盡量一樣（2026-10-25：
// 人力要分散、不要集中）；同樣多時先休不是出貨優先日的日子，再來休比較晚的日子（週一、週二出貨要排滿）。
// 手動鎖定、優先人選先規劃好、輪到他印單的日子不動。
function planPtDaysOff(ctx, weekdays, rotation) {
  const pts = ctx.activeStaff.filter((s) => s.employment_type === "PT" && s.auto_schedule_weekdays !== false);
  // 錯開規則分到做進貨的日子跟印單日一樣不能休（planInboundPtDays）
  const reserved = (s, d) => rotation.assignments.get(d) === s.id || (ctx.inboundPlan.get(d) || []).includes(s.id);
  const fixedDay = (s, d) => (ctx.lockedDaysByPt.get(s.id) || new Set()).has(d) || reserved(s, d);
  const flexibleDays = (s) => weekdays.filter((d) => !onLeave(ctx, s.id, d) && !fixedDay(s, d));
  // 輪到他印單、分到做進貨的日子還沒算進已用天數，但一定會上班，先扣掉
  const printingDays = (s) =>
    weekdays.filter((d) => reserved(s, d) && !onLeave(ctx, s.id, d) && !(ctx.lockedDaysByPt.get(s.id) || new Set()).has(d)).length;
  const needOff = (s) =>
    flexibleDays(s).length - Math.max(0, ptCap(ctx, s) - (ctx.ptDaysUsedThisWeek.get(s.id) || 0) - printingDays(s));
  // 預計上班人數：有空的人，扣掉天數已經被固定的日子（印單、手動鎖定等）用完、這天其實來不了的 PT
  const remainingAfterFixed = (s) =>
    ptCap(ctx, s) - (ctx.ptDaysUsedThisWeek.get(s.id) || 0) - printingDays(s);
  const expectedCount = (d) =>
    ctx.activeStaff.filter(
      (s) =>
        autoScheduleOk(s, d) &&
        !onLeave(ctx, s.id, d) &&
        (s.employment_type !== "PT" || fixedDay(s, d) || remainingAfterFixed(s) > 0)
    ).length;

  for (;;) {
    const waiting = pts.filter((s) => needOff(s) > 0);
    if (waiting.length === 0) break;
    const days = [...new Set(waiting.flatMap(flexibleDays))]
      .map((d) => ({ d, count: expectedCount(d), priority: isPriorityShippingDay(d, ctx.specialDates).isPriority }))
      .sort((a, b) => b.count - a.count || Number(a.priority) - Number(b.priority) || (a.d < b.d ? 1 : -1));
    const { d } = days[0];
    const s = waiting
      .filter((x) => flexibleDays(x).includes(d))
      // 「多」組最後才休；會的崗位少、這個月請假多的人先休，天數留給會的多、配合度高的人（2026-10-25 補充決議）
      // 排班順序「最後」的先休（2026-11-18）
      .sort(
        (a, b) =>
          orderRank(b) - orderRank(a) ||
          Number(b.saturday_group !== "多") - Number(a.saturday_group !== "多") ||
          countLevel3(a.id, ctx.abilities, ctx.shippingPositionIds) - countLevel3(b.id, ctx.abilities, ctx.shippingPositionIds) ||
          (ctx.monthLeave.get(b.id) || 0) - (ctx.monthLeave.get(a.id) || 0) ||
          needOff(b) - needOff(a) ||
          a.name.localeCompare(b.name, "zh-Hant")
      )[0];
    markDayOff(ctx, s.id, d);
    ctx.warnings.push({
      type: "day_off",
      date: d,
      ptId: s.id,
      message: `PT ${s.name} 本週能上的天數超過 ${ptCap(ctx, s)} 天上限，系統安排 ${d}（週${WEEKDAY_NAMES[getWeekdayIndex(d)]}）休假，讓每天人力平均，可以自己調整`,
    });
  }
}

// 十六之〇之一、進貨組 PT 錯開上班（2026-11-06 決議，記在 issue #1）
//
// 週一～週五每天剛好一位進貨組 PT 做進貨：兩位都有空時只排一位，另一位那天當成系統安排的休假。
// 那天上午、下午都排出貨（手動指定、輪到印單）的進貨組 PT 不算在這條規則裡；每天上午支援出貨（2026-11-15）照樣算。
// 天數平均分：本週天數（含週六）少的先拿，一樣多時上週做進貨天數少的先拿（下週換過來），再來三級崗位多的。
// 進貨組正職、週六不受限。
function inboundPts(ctx) {
  return ctx.activeStaff.filter((s) => s.employment_type === "PT" && s.primary_group === GROUP_INBOUND && s.auto_schedule_weekdays !== false);
}

function rowGroup(ctx, r) {
  return (ctx.allPositionById.get(r.position_id) || {}).group;
}

function shipsAllDay(ctx, ptId, date) {
  const shipSlots = new Set(
    ctx.scheduleRows.filter((r) => r.date === date && r.pt_id === ptId && r.priority === 1 && rowGroup(ctx, r) === GROUP_SHIPPING).map((r) => r.slot)
  );
  return MORNING_SLOTS.some((sl) => shipSlots.has(sl)) && AFTERNOON_SLOTS.some((sl) => shipSlots.has(sl));
}

function doesInboundOnDay(ctx, ptId, date) {
  return ctx.scheduleRows.some((r) => r.date === date && r.pt_id === ptId && r.priority === 1 && rowGroup(ctx, r) === GROUP_INBOUND);
}

function planInboundPtDays(ctx, weekdays, rotation, input) {
  const pts = inboundPts(ctx);
  if (pts.length < 2) return;
  // 進貨組 PT 每天上午都支援出貨（2026-11-15），只有上午、下午都排出貨的才不算在錯開規則裡
  const ships = (s, d) => shipsAllDay(ctx, s.id, d) || rotation.assignments.get(d) === s.id;
  const lastWeek = new Map(
    pts.map((s) => {
      const rows = (input.previousWeekSchedule || []).filter((r) => r.pt_id === s.id && (r.priority || 1) === 1);
      const days = new Set(rows.filter((r) => rowGroup(ctx, r) === GROUP_INBOUND).map((r) => r.date));
      for (const r of rows) if (rowGroup(ctx, r) === GROUP_SHIPPING) days.delete(r.date);
      return [s.id, days.size];
    })
  );
  // 本週還能排幾天：上限扣掉已經用掉的（週六、手動鎖定）跟輪到印單、還沒算進去的日子
  const printing = (s) => weekdays.filter((d) => rotation.assignments.get(d) === s.id && !(ctx.lockedDaysByPt.get(s.id) || new Set()).has(d)).length;
  const room = new Map(pts.map((s) => [s.id, ptCap(ctx, s) - (ctx.ptDaysUsedThisWeek.get(s.id) || 0) - printing(s)]));
  const given = new Map(pts.map((s) => [s.id, 0]));
  const plan = new Map();

  // 已經鎖定做進貨的日子就是她的
  for (const d of weekdays) {
    const fixed = pts.filter((s) => !ships(s, d) && (doesInboundOnDay(ctx, s.id, d) || (ctx.lockedDaysByPt.get(s.id) || new Set()).has(d)));
    if (fixed.length > 0) plan.set(d, fixed.map((s) => s.id));
  }
  const candidates = (d) => pts.filter((s) => !ships(s, d) && !onLeave(ctx, s.id, d) && room.get(s.id) - given.get(s.id) > 0);
  // 能做的人少的日子先分（另一位那天排出貨時只剩一位能做），天數不夠時缺人落在還有別人能做的日子
  const open = weekdays
    .filter((d) => !plan.has(d))
    .sort((a, b) => candidates(a).length - candidates(b).length || (a < b ? -1 : 1));
  for (const d of open) {
    // 週六、手動鎖定的天數一起算，兩位整週天數才會平均
    const total = (s) => (ctx.ptDaysUsedThisWeek.get(s.id) || 0) + given.get(s.id);
    const pick = candidates(d).sort(
      (a, b) =>
        total(a) - total(b) ||
        lastWeek.get(a.id) - lastWeek.get(b.id) ||
        countLevel3(b.id, ctx.abilities, ctx.inboundPositionIds) - countLevel3(a.id, ctx.abilities, ctx.inboundPositionIds) ||
        a.name.localeCompare(b.name, "zh-Hant")
    )[0];
    if (!pick) continue;
    plan.set(d, [pick.id]);
    given.set(pick.id, given.get(pick.id) + 1);
  }

  ctx.inboundPlan = plan;
  for (const [d, ids] of plan) {
    const doer = ids.map((id) => lookupStaffName(ctx, id)).join("、");
    for (const s of pts) {
      if (ids.includes(s.id) || ships(s, d) || onLeave(ctx, s.id, d)) continue;
      markDayOff(ctx, s.id, d);
      ctx.warnings.push({
        type: "day_off",
        date: d,
        ptId: s.id,
        message: `進貨組 PT 錯開上班：${d}（週${WEEKDAY_NAMES[getWeekdayIndex(d)]}）由 ${doer} 做進貨，${s.name} 這天不排，可以自己調整`,
      });
    }
  }
}

// 排班順序比時數（2026-11-21 Cynthia 決議「不缺人優先，加提醒」）：同一組的 PT，排序後面的人半天數比前面的人多就提醒。
// 自動排班會先試著對調，換了會缺人才留著（例如前面的人不會做那些崗位）
function checkScheduleOrder(ctx, weekDates) {
  const pts = ctx.activeStaff.filter((s) => s.employment_type === "PT" && s.auto_schedule_weekdays !== false && s.id !== ctx.dailyDriverId);
  const halves = (id) =>
    new Set(
      ctx.scheduleRows
        .filter((r) => r.priority === 1 && r.pt_id === id && weekDates.includes(r.date))
        .map((r) => `${r.date}|${MORNING_SLOTS.includes(r.slot) ? "上午" : "下午"}`)
    ).size;
  const label = (s) => (s.schedule_order === "最後" ? "最後才排" : s.schedule_order || "一般");
  for (const lo of pts) {
    const ahead = pts.filter((hi) => hi.primary_group === lo.primary_group && orderRank(hi) < orderRank(lo) && halves(hi.id) < halves(lo.id));
    if (ahead.length === 0) continue;
    ctx.warnings.push({
      type: "order",
      ptId: lo.id,
      message: `排班順序：${lo.name}（${label(lo)}）本週 ${halves(lo.id)} 個半天，比 ${ahead.map((hi) => `${hi.name}（${label(hi)}）${halves(hi.id)} 個半天`).join("、")}多`,
    });
  }
}

function checkInboundPtDay(ctx, date) {
  const pts = inboundPts(ctx);
  if (pts.length === 0) return;
  // 上午、下午都排出貨（只剩出貨完成後做進貨）的不算；上午支援出貨、下午做進貨的算（2026-11-06 Cynthia 確認）
  if (!pts.some((s) => doesInboundOnDay(ctx, s.id, date) && !shipsAllDay(ctx, s.id, date))) {
    ctx.warnings.push({ type: "shortage", date, message: `${date}：沒有進貨組 PT 做進貨（每天至少要一位，上午、下午都排出貨的不算）` });
  }
  const counted = pts.filter((s) => doesInboundOnDay(ctx, s.id, date) && !shipsAllDay(ctx, s.id, date));
  if (counted.length >= 2) {
    ctx.warnings.push({
      type: "locked",
      date,
      ptId: counted[1].id,
      message: `不符合規則：${date} ${counted.map((s) => s.name).join("、")} 同一天都做進貨（進貨組 PT 要錯開上班）`,
    });
  }
}

// 出貨組的人在出訂單後被系統排去進貨＝出貨崗位沒有他的位置，提醒 Cynthia 重新安排（2026-11-06）；手動排的不提醒
function checkShippingStaffOnInbound(ctx, date) {
  for (const r of ctx.scheduleRows) {
    if (r.date !== date || r.priority !== 1 || r.source !== "auto" || NON_SHIPPING_SLOTS.includes(r.slot)) continue;
    const s = ctx.activeStaff.find((x) => x.id === r.pt_id);
    if (!s || s.primary_group !== GROUP_SHIPPING || rowGroup(ctx, r) !== GROUP_INBOUND) continue;
    ctx.warnings.push({
      type: "shipping_on_inbound",
      date,
      slot: r.slot,
      positionId: r.position_id,
      ptId: r.pt_id,
      message: `${date} ${r.slot}：出貨組的 ${s.name} 被排去${r.position_name}，請看要不要重新安排`,
    });
  }
}

function validateFullTimeDays(ctx, weekDates) {
  for (const s of ctx.activeStaff.filter((x) => x.employment_type === "正職")) {
    const days = new Set(
      ctx.scheduleRows.filter((r) => r.pt_id === s.id && r.priority === 1 && weekDates.includes(r.date)).map((r) => r.date)
    );
    if (days.size > FULL_TIME_MAX_DAYS) {
      ctx.warnings.push({
        type: "overtime",
        date: [...days].sort()[0],
        ptId: s.id,
        message: `正職 ${s.name} 本週排了 ${days.size} 天，超過一週 5 天，請確認是補班`,
      });
    }
  }
}

// ----------------------------------------------------------------------------
// 十六之一、有優先人選的崗位：整週先規劃（第十次補充決議）
//
// 排完週六、排平日其他崗位之前，先把有設優先人選的崗位（目前只有出箱貨：林清瑞 → 李睿懷）
// 週一到週五每一天的人排好，排好的格子之後就當成固定的，平日每個時段的「越少越先排」
// 不會再動它們，而且那幾天一開始就算進 PT 4 天上限（等於替他預留了天數）。
//
// 做法（適用於任何有優先人選的崗位）：照優先順序一個一個人來——
//   1. 先算這個人本週還能多排幾天（PT＝4 減掉已經用掉的天數，週六、手動鎖定都算；正職不限）
//   2. 找出他能做的日子：那天這個崗位的時段他可以上班、能力三級、性別符合、組別規則允許
//      （進貨組的人只有出貨優先日能排出貨崗位）、那個時段沒被鎖在別的崗位，而且那天還缺人
//   3. 日子不夠他全部做時，先挑「後面的優先人選做不了」的日子，留下後面的人也能做的日子給他們
//      （這就是替後面的人保留天數）；同樣情況照日期先後
//   4. 排進去，再輪到下一個優先人選補剩下沒人的日子
// 優先人選都排不了的日子，留給平日一般流程照一般挑人順序補（崗位內仍是優先人選先挑）。
// ----------------------------------------------------------------------------

function planPreferredPositions(ctx, weekdays, rotation) {
  for (const [positionId, prefIds] of ctx.preferredByPosition) {
    const position = ctx.positionById.get(positionId);
    if (!position) continue; // 不納入自動排班的崗位不規劃
    const slots = ctx.slotsForPosition.get(positionId) || [];
    const people = prefIds.map((id) => ctx.activeStaff.find((s) => s.id === id)).filter(Boolean);

    const need = new Map(); // date|slot -> 還缺幾人
    for (const d of weekdays) {
      const info = isPriorityShippingDay(d, ctx.specialDates);
      for (const sl of slots) {
        const target = baseTarget(position, ctx, info.isPriority, info.extraHeadcount, d, sl);
        need.set(`${d}|${sl}`, Math.max(0, target - currentPriorityCount(ctx, d, sl, positionId)));
      }
    }
    // 車趟的人在車趟的時段固定跑車趟（2026-11-19），不先規劃進別的崗位
    const driverSlots = position.name === DAILY_POSITION_NAME ? [] : ctx.slotsForPosition.get(ctx.positions.find((p) => p.name === DAILY_POSITION_NAME)?.id) || [];
    const coverableSlots = (s, d) => {
      const isPriority = isPriorityShippingDay(d, ctx.specialDates).isPriority;
      if (position.group === GROUP_SHIPPING && s.primary_group !== GROUP_SHIPPING && !isPriority) return [];
      if (!positionAllowed(s, position) || getLevel(s.id, positionId, ctx.abilities) !== 3) return [];
      return slots.filter(
        (sl) =>
          need.get(`${d}|${sl}`) > 0 &&
          !(s.id === ctx.dailyDriverId && driverSlots.includes(sl)) &&
          inboundSupportSlotOk(s, position, sl) &&
          !hasBackupHere(ctx, d, sl, s.id, positionId) &&
          isAvailableForSlotToday(s.id, d, sl, ctx) &&
          !isAssignedThisSlot(ctx, d, sl, s.id)
      );
    };
    const booked = (s, d) => (ctx.lockedDaysByPt.get(s.id) || new Set()).has(d);
    // 輪到他印單的日子一定會上班：不另外佔天數，也要先替那幾天留好天數（2026-11-20：被排去出箱貨把印單日的天數用掉）
    const printing = (s, d) => rotation.assignments.get(d) === s.id && !booked(s, d) && !onLeave(ctx, s.id, d);

    people.forEach((s, idx) => {
      const lowerRanked = people.slice(idx + 1);
      const days = weekdays
        .filter((d) => coverableSlots(s, d).length > 0)
        .map((d) => ({ d, others: lowerRanked.filter((o) => coverableSlots(o, d).length > 0).length, free: booked(s, d) || printing(s, d) }))
        .sort((a, b) => (b.free ? 1 : 0) - (a.free ? 1 : 0) || a.others - b.others || (a.d < b.d ? -1 : 1));
      let capacity = s.employment_type === "PT" ? ptCap(ctx, s) - (ctx.ptDaysUsedThisWeek.get(s.id) || 0) - weekdays.filter((d) => printing(s, d)).length : Infinity;
      for (const { d, free } of days) {
        if (!free && capacity <= 0) continue;
        const toFill = coverableSlots(s, d);
        if (toFill.length === 0) continue;
        for (const sl of toFill) {
          commitAssignment(ctx, d, sl, position, s.id, 1);
          need.set(`${d}|${sl}`, need.get(`${d}|${sl}`) - 1);
        }
        ctx.preferredPlan.push({ positionId, date: d, ptId: s.id, rank: idx + 1 });
        if (!free) {
          if (!ctx.lockedDaysByPt.has(s.id)) ctx.lockedDaysByPt.set(s.id, new Set());
          ctx.lockedDaysByPt.get(s.id).add(d);
          ctx.ptDaysUsedThisWeek.set(s.id, (ctx.ptDaysUsedThisWeek.get(s.id) || 0) + 1);
          capacity--;
        }
      }
    });
  }
}

// ----------------------------------------------------------------------------
// 十六之二、任務型崗位（第十二、十四次補充決議）：處理批發訂單、處理退貨、盤點
//
// 這三個崗位不納入一般自動排班（included_in_auto_schedule＝false），只透過兩種任務登記出現，
// 而且是每天「最後」才排：出貨崗位、處理進貨、備援、正職保底、沒事做的人補處理進貨都排完之後。
//   - input.taskTemplates（固定任務，每週重複）：{ position_id, slot, weekdays, pt_id, substitute_pt_id|null }
//       weekdays 用 0＝週一…4＝週五（跟 getWeekdayIndex 一樣）。每一次：
//       指定人員那個時段已經有別的主要工作（例如印單、手動鎖定）→ 不排他、也不找代班
//       指定人員請假／那個時段沒登記上班 → 有代班就由代班補（一樣要符合資格），沒有就留空＋提醒
//   - input.taskRequests（本週任務，單次）：{ date, slot, position_id, headcount, pt_id|null（或 pt_ids） }
//       系統不再自己挑人（第十四次補充決議）。指定的人：
//         那個時段在處理進貨 → 從處理進貨移到任務（處理進貨少了人，照常跳缺人提醒）
//         那個時段已排出貨崗位或印單（或其他工作）→ 不動，提醒手動調整
//         請假／沒空 → 提醒，那個位子留空
//       沒指定（或指定人數少於需要人數）的位子 → 不排人，跳 task_manual 提醒請 Cynthia 手動指定
// 週六、國定假日不排任務（週六的本週任務只提醒）。「平日不自動排」只限一般自動排班，任務可以排到許庭瑄。
// ----------------------------------------------------------------------------

function registeredForSlot(ctx, ptId, date, slot) {
  const a = getAvailability(ptId, date, ctx.availability);
  return !a || isAvailableForSlot(a.range, slot); // 沒登記照既有規則視為全天可上班
}

function templatesOn(ctx, date) {
  return ctx.taskTemplates.filter((t) => {
    const p = ctx.allPositionById.get(t.position_id);
    return p && p.is_active !== false && (t.weekdays || []).includes(getWeekdayIndex(date));
  });
}

// 這個人這天有沒有「會排到他」的固定任務（他那個時段有登記上班）。任務最後才排，
// 但正職保底檢查在任務之前跑，所以先用這個判斷，結果跟任務已經排進去時一樣
function hasTemplateWork(ctx, staffRow, date) {
  return templatesOn(ctx, date).some((t) => t.pt_id === staffRow.id && registeredForSlot(ctx, staffRow.id, date, t.slot));
}

// 這個人這天這個時段是不是固定任務的指定人員（頂印單時優先找沒有固定任務的人用）
function isTemplatePerson(ctx, ptId, date, slot) {
  return templatesOn(ctx, date).some((t) => t.pt_id === ptId && t.slot === slot && registeredForSlot(ctx, ptId, date, slot));
}

const workingOn = (ctx, ptId, date) => ctx.scheduleRows.some((r) => r.date === date && r.pt_id === ptId && r.priority === 1);

// 能不能多排這一格：那個時段有登記上班；當天本來沒上班的話，還要沒到每週天數上限（PT 4 天、正職 5 天）
function freeToAdd(ctx, staffRow, date, slot) {
  if (!registeredForSlot(ctx, staffRow.id, date, slot)) return false;
  if (workingOn(ctx, staffRow.id, date)) return true;
  return isUnderWeeklyCap(staffRow.id, staffRow, ctx, date);
}

function taskEligible(ctx, staffRow, position, date, slot) {
  if (!staffRow || isAssignedThisSlot(ctx, date, slot, staffRow.id)) return false;
  if (!freeToAdd(ctx, staffRow, date, slot) || !positionAllowed(staffRow, position)) return false;
  const level = getLevel(staffRow.id, position.id, ctx.abilities);
  if (level === 3) return true;
  // 二級照既有能力規則：這個任務這個時段已經有三級的人才能排
  return (
    level === 2 &&
    ctx.scheduleRows.some(
      (r) => r.date === date && r.slot === slot && r.position_id === position.id && r.priority === 1 && getLevel(r.pt_id, position.id, ctx.abilities) === 3
    )
  );
}

function commitTask(ctx, date, slot, position, ptId, kind) {
  ctx.scheduleRows.push({
    date,
    slot,
    position_id: position.id,
    position_name: position.name,
    pt_id: ptId,
    pt_name: lookupStaffName(ctx, ptId),
    priority: 1,
    source: "auto",
    task: kind,
  });
  markAssignedThisSlot(ctx, date, slot, ptId);
}

function taskDayLabel(d) {
  return `${d}（週${WEEKDAY_NAMES[getWeekdayIndex(d)]}）`;
}

function processTemplatesForDay(ctx, date) {
  for (const t of templatesOn(ctx, date)) {
    const position = ctx.allPositionById.get(t.position_id);
    const log = { kind: "固定任務", date, slot: t.slot, positionId: position.id, ptId: t.pt_id, assignedId: null, result: "" };
    ctx.taskLog.push(log);
    const person = ctx.activeStaff.find((s) => s.id === t.pt_id);
    if (person && isAssignedThisSlot(ctx, date, t.slot, person.id)) {
      log.result = "跳過（這個時段已經有別的主要工作，不找代班）";
      continue;
    }
    if (person && freeToAdd(ctx, person, date, t.slot)) {
      commitTask(ctx, date, t.slot, position, person.id, "固定任務");
      log.assignedId = person.id;
      log.result = "排入";
      continue;
    }
    const who = person ? person.name : t.pt_id;
    const sub = t.substitute_pt_id ? ctx.activeStaff.find((s) => s.id === t.substitute_pt_id) : null;
    if (sub && taskEligible(ctx, sub, position, date, t.slot)) {
      commitTask(ctx, date, t.slot, position, sub.id, "固定任務");
      ctx.scheduleRows[ctx.scheduleRows.length - 1].substituteFor = t.pt_id;
      log.assignedId = sub.id;
      log.result = "代班";
      ctx.warnings.push({
        type: "task",
        date,
        message: `${taskDayLabel(date)} ${t.slot}「${position.name}」：${who} 請假／沒空，由代班的 ${sub.name} 處理`,
      });
      continue;
    }
    log.result = "留空";
    ctx.warnings.push({
      type: "task",
      date,
      message: `${taskDayLabel(date)} ${t.slot}「${position.name}」：${who} 請假／沒空，${
        sub ? `代班的 ${sub.name} 也不能排（請假、這個時段已有工作或不符合資格）` : "沒有設定代班人員"
      }，這一格留空，請 Cynthia 手動安排`,
    });
  }
}

function requestNamedIds(req) {
  return [...new Set([...(req.pt_ids || []), ...(req.pt_id ? [req.pt_id] : [])])];
}

function processRequestsForDay(ctx, date) {
  const inbound = ctx.positions.find((p) => p.name === "處理進貨");
  for (const req of ctx.taskRequests.filter((r) => r.date === date)) {
    const position = ctx.allPositionById.get(req.position_id);
    if (!position || position.is_active === false) continue;
    const label = `${taskDayLabel(date)} ${req.slot}「${position.name}」`;
    const named = requestNamedIds(req);
    const log = { kind: "本週任務", date, slot: req.slot, positionId: position.id, ptId: named[0] || null, named, placed: [], need: req.headcount || 1, result: "" };
    ctx.taskLog.push(log);
    const notes = [];
    for (const id of named) {
      const person = ctx.activeStaff.find((s) => s.id === id);
      const name = person ? person.name : id;
      // 已經先保留給任務、或手動排在這個任務（含備援）
      if (ctx.scheduleRows.some((r) => r.date === date && r.slot === req.slot && r.pt_id === id && r.position_id === position.id)) {
        log.placed.push(id);
        continue;
      }
      const current = ctx.scheduleRows.find((r) => r.date === date && r.slot === req.slot && r.pt_id === id && r.priority === 1);
      const driverBackup = ctx.scheduleRows.find((r) => r.date === date && r.slot === req.slot && r.pt_id === id && r.priority === 2);
      if (current && id === ctx.dailyDriverId && current.position_name === DAILY_POSITION_NAME && (!driverBackup || driverBackup.source === "auto")) {
        // 車趟的人那個時段固定跑車趟，任務排成備援（跟 Cynthia 11/23 手動排的一樣），系統排的其他備援讓給任務
        if (driverBackup) ctx.scheduleRows.splice(ctx.scheduleRows.indexOf(driverBackup), 1);
        ctx.scheduleRows.push({ ...current, position_id: position.id, position_name: position.name, priority: 2, source: "auto", task: "本週任務" });
        log.placed.push(id);
        continue;
      }
      if (!person || (!current && !freeToAdd(ctx, person, date, req.slot))) {
        notes.push(`${name}請假／沒空`);
        ctx.warnings.push({ type: "task", date, message: `${label}：指定的 ${name} 請假、那個時段沒登記上班或已達本週天數上限，這個位子留空，請手動調整` });
        continue;
      }
      if (current && inbound && current.position_id === inbound.id && current.source !== "manual") {
        // 從處理進貨移到任務；處理進貨如果因此低於那格的目標，照常跳缺人提醒
        ctx.scheduleRows.splice(ctx.scheduleRows.indexOf(current), 1);
        ctx.assignedTodayBySlot.get(slotKey(date, req.slot)).delete(id);
        commitTask(ctx, date, req.slot, position, id, "本週任務");
        log.placed.push(id);
        const target = ctx.slotTargets.get(`${date}|${req.slot}|${inbound.id}`) || 0;
        const filled = currentPriorityCount(ctx, date, req.slot, inbound.id);
        if (filled < target) {
          ctx.warnings = ctx.warnings.filter((w) => !(w.type === "shortage" && w.date === date && w.slot === req.slot && w.positionId === inbound.id));
          ctx.warnings.push({
            type: "shortage",
            date,
            message: `${date} ${req.slot} ${inbound.name}：需要 ${target} 人，只排到 ${filled} 人（${name} 改去做本週任務）`,
            slot: req.slot,
            positionId: inbound.id,
            target,
          });
        }
        continue;
      }
      if (current) {
        const pos = ctx.allPositionById.get(current.position_id);
        const what = pos && pos.group === GROUP_SHIPPING ? "出貨/印單" : `「${current.position_name}」`;
        notes.push(`${name}已排${what}`);
        ctx.warnings.push({ type: "task", date, message: `${label}：指定的 ${name} 那個時段已排${what}，請手動調整` });
        continue;
      }
      commitTask(ctx, date, req.slot, position, id, "本週任務");
      log.placed.push(id);
    }
    const missing = Math.max(0, (req.headcount || 1) - named.length);
    if (missing > 0) {
      ctx.warnings.push({ type: "task_manual", date, slot: req.slot, positionId: position.id, message: `${label} 需要安排 ${missing} 人，請手動指定` });
    }
    log.result = [log.placed.length ? `排入 ${log.placed.length} 人` : "", ...notes, missing ? `待手動指定 ${missing} 人` : ""].filter(Boolean).join("；");
  }
}

// 本週任務指定的人先保留給任務（2026-11-20 Cynthia 決議）：排出貨之前就放進任務，出貨改用其他人補，
// 那天也算他已經要上班（跟手動鎖定一樣不會被排休假）。輪到他印單的時段、車趟的人在車趟時段不搶，
// 照 processRequestsForDay 處理（車趟的人改排任務備援）
function reserveRequestedTasks(ctx, weekDates, rotation) {
  const driverSlots = ctx.slotsForPosition.get(ctx.positions.find((p) => p.name === DAILY_POSITION_NAME)?.id) || [];
  for (const req of ctx.taskRequests) {
    const { date, slot } = req;
    const position = ctx.allPositionById.get(req.position_id);
    if (!position || position.is_active === false || !weekDates.includes(date)) continue;
    if (isSaturday(date) || isSunday(date) || isHolidayDate(date, ctx.specialDates)) continue;
    for (const id of requestNamedIds(req)) {
      const person = ctx.activeStaff.find((s) => s.id === id);
      if (!person || isAssignedThisSlot(ctx, date, slot, id) || !registeredForSlot(ctx, id, date, slot)) continue;
      if (rotation.assignments.get(date) === id && ["上午出訂單前", "下午出訂單前"].includes(slot)) continue;
      if (id === ctx.dailyDriverId && driverSlots.includes(slot)) continue;
      if (!isUnderWeeklyCap(id, person, ctx, date)) continue;
      commitTask(ctx, date, slot, position, id, "本週任務");
      if (!ctx.lockedDaysByPt.has(id)) ctx.lockedDaysByPt.set(id, new Set());
      if (!ctx.lockedDaysByPt.get(id).has(date)) {
        ctx.lockedDaysByPt.get(id).add(date);
        ctx.ptDaysUsedThisWeek.set(id, (ctx.ptDaysUsedThisWeek.get(id) || 0) + 1);
      }
    }
  }
}

// 週六、國定假日、不在這週的本週任務：只提醒
function warnUnplacedRequests(ctx, weekDates) {
  for (const req of ctx.taskRequests) {
    const position = ctx.allPositionById.get(req.position_id);
    if (!position || position.is_active === false) continue;
    let why = null;
    if (!weekDates.includes(req.date) || isSunday(req.date)) why = "不在這週的上班日";
    else if (isHolidayDate(req.date, ctx.specialDates)) why = "這天是國定假日，不排班";
    else if (isSaturday(req.date)) why = "週六的任務系統不排，請手動安排";
    if (!why) continue;
    ctx.taskLog.push({ kind: "本週任務", date: req.date, slot: req.slot, positionId: position.id, ptId: requestNamedIds(req)[0] || null, named: requestNamedIds(req), placed: [], need: req.headcount || 1, result: `只提醒（${why}）` });
    ctx.warnings.push({ type: "task_manual", date: req.date, slot: req.slot, positionId: position.id, message: `${taskDayLabel(req.date)} ${req.slot}「${position.name}」：${why}` });
  }
}

// ----------------------------------------------------------------------------
// 十七、主流程：generateWeekSchedule
// ----------------------------------------------------------------------------

// 人力精實（2026-11-15 Cynthia 決議）：出貨組的人在出貨時段（上午／下午出訂單後）被排去做進貨，代表那半天出貨人力過剩，
// 改成那半天休假再重排一次，直到沒有這種情況；整天都沒有出貨工作才整天休假。那半天有手動格子的不動。
// 進貨組 PT 也一樣（2026-11-17 Cynthia 決議「出貨組優先」）：平日上午出貨已經被出貨組排滿、他沒排進出貨，就休上午、下午照常做進貨
const HALF_OF_SHIPPING_SLOT = { 上午出訂單後: "上午", 下午出訂單後: "下午" };
const RANGE_HALVES = { 全天: ["上午", "下午"], 只上午: ["上午"], 只下午: ["下午"], [LEAN_AFTERNOON]: ["下午"], 全天休假: [] };
const HALF_SLOTS = { 上午: MORNING_SLOTS, 下午: [...AFTERNOON_SLOTS, "出貨完成後"] };
const morningSupportPt = (s) => s.employment_type === "PT" && s.primary_group === GROUP_INBOUND && !s.skip_priority_shipping_support;
// 控制人力成本（2026-11-18 Cynthia 決議）：PT 半天整個沒有工作也休那半天；人多時盡量砍整天——每次挑一位有休半天的人
// 試著整天休假再重排，缺人、任務提醒沒有新增或變嚴重才照這樣排。排班順序「最後」的先試、本週天數多的先試，
// 每人每週至少留 1 天；週六、車趟、那天有手動格子的不動
const PROBLEM_TYPES = ["shortage", "task", "manual"];
const MAX_DAY_OFF_TRIALS = 40;
const MAX_SWAP_TRIALS = 40;

function generateWeekSchedule(input) {
  const staffById = new Map(input.staff.map((s) => [s.id, s]));
  const groupById = new Map(input.positions.map((p) => [p.id, p.group]));
  const usable = input.positions.filter((p) => p.is_active !== false && p.included_in_auto_schedule !== false);
  const shippingIds = usable.filter((p) => p.group === GROUP_SHIPPING).map((p) => p.id);
  const driverId = findDailyDriverId(usable, input.staff.filter((s) => s.is_active), input.abilities, input);
  const leanPt = (s) => !!s && s.employment_type === "PT" && s.auto_schedule_weekdays !== false && s.id !== driverId;
  const registeredHalves = (ptId, date) => {
    const registered = input.availability.find((a) => a.pt_id === ptId && a.date === date);
    return RANGE_HALVES[registered ? registered.range : "全天"];
  };

  // 照目前的整天休假（daysOff）排一次，再把多出來的半天改成休假重排，直到沒有閒置的半天
  const lean = (daysOff) => {
    const halvesOff = new Map(); // ptId|date -> Set("上午"|"下午")
    const idleHalf = new Set(); // ptId|date：至少有一個半天是「整個沒有工作」才休的
    const runOnce = () => {
      const changed = new Set([...halvesOff.keys(), ...daysOff]);
      const availability = input.availability.filter((a) => !changed.has(`${a.pt_id}|${a.date}`));
      for (const key of changed) {
        const [pt_id, date] = key.split("|");
        const left = daysOff.has(key) ? [] : registeredHalves(pt_id, date).filter((h) => !halvesOff.get(key).has(h));
        const wholeDay = registeredHalves(pt_id, date).length === 2;
        const half = left[0] === "下午" && wholeDay ? LEAN_AFTERNOON : `只${left[0]}`;
        availability.push({ pt_id, date, range: left.length === 2 ? "全天" : left.length === 1 ? half : "全天休假" });
      }
      return generateWeekScheduleOnce({ ...input, availability });
    };
    let result = runOnce();
    for (let round = 0; round < 10; round++) {
      let added = false;
      const manualIn = (ptId, date, half) =>
        result.schedule.some((x) => x.date === date && x.pt_id === ptId && x.source !== "auto" && HALF_SLOTS[half].includes(x.slot));
      const addHalf = (ptId, date, half) => {
        const key = `${ptId}|${date}`;
        if (!halvesOff.has(key)) halvesOff.set(key, new Set());
        if (halvesOff.get(key).has(half)) return false;
        halvesOff.get(key).add(half);
        added = true;
        return true;
      };
      for (const r of result.schedule) {
        const half = HALF_OF_SHIPPING_SLOT[r.slot];
        const staffRow = staffById.get(r.pt_id);
        if (!half || r.source !== "auto" || r.priority !== 1 || !staffRow || groupById.get(r.position_id) !== GROUP_INBOUND) continue;
        if (staffRow.primary_group !== GROUP_SHIPPING && !(morningSupportPt(staffRow) && r.slot === INBOUND_SUPPORT_SLOT && !isSaturday(r.date))) continue;
        if (manualIn(r.pt_id, r.date, half)) continue;
        addHalf(r.pt_id, r.date, half);
      }
      const workDays = new Set(result.schedule.filter((r) => r.priority === 1).map((r) => `${r.pt_id}|${r.date}`));
      for (const key of workDays) {
        const [ptId, date] = key.split("|");
        if (isSaturday(date) || !leanPt(staffById.get(ptId))) continue;
        for (const half of registeredHalves(ptId, date)) {
          if (halvesOff.get(key)?.has(half)) continue;
          const busy = result.schedule.some((r) => r.date === date && r.pt_id === ptId && r.priority === 1 && HALF_SLOTS[half].includes(r.slot));
          if (!busy && !manualIn(ptId, date, half) && addHalf(ptId, date, half)) idleHalf.add(key);
        }
      }
      if (!added) break;
      result = runOnce();
    }
    return { result, halvesOff, idleHalf };
  };

  const daysOff = new Set();
  let best = lean(daysOff);
  // 「每天至少一位進貨組 PT 做進貨」只在 checkWeekSchedule 檢查，這裡自己算：有進貨組 PT 做進貨、而且不是上午下午都在出貨的日子
  const inboundCovered = (res) => {
    const rows = res.schedule.filter((r) => r.priority === 1 && staffById.get(r.pt_id)?.employment_type === "PT" && staffById.get(r.pt_id).primary_group === GROUP_INBOUND);
    const shipsIn = (ptId, date, slots) => rows.some((r) => r.pt_id === ptId && r.date === date && slots.includes(r.slot) && groupById.get(r.position_id) === GROUP_SHIPPING);
    return rows
      .filter((r) => groupById.get(r.position_id) === GROUP_INBOUND && !(shipsIn(r.pt_id, r.date, MORNING_SLOTS) && shipsIn(r.pt_id, r.date, AFTERNOON_SLOTS)))
      .map((r) => `進貨組 PT 做進貨|${r.date}`);
  };
  const ptHalves = (res) =>
    new Set(
      res.schedule
        .filter((r) => r.priority === 1 && staffById.get(r.pt_id)?.employment_type === "PT")
        .map((r) => `${r.pt_id}|${r.date}|${HALF_SLOTS.上午.includes(r.slot) ? "上午" : "下午"}`)
    ).size;
  const problems = (res) => {
    const covered = new Set(inboundCovered(res));
    const missing = getWeekDates(input.weekStart).slice(0, 5).filter((d) => !covered.has(`進貨組 PT 做進貨|${d}`)).map((d) => `沒有進貨組 PT 做進貨|${d}`);
    return new Set([...res.warnings.filter((w) => PROBLEM_TYPES.includes(w.type)).map((w) => w.message), ...missing]);
  };
  const tried = new Set();
  for (let trials = 0; trials < MAX_DAY_OFF_TRIALS; trials++) {
    const rows = best.result.schedule.filter((r) => r.priority === 1);
    const daysWorked = (ptId) => new Set(rows.filter((r) => r.pt_id === ptId).map((r) => r.date)).size;
    const candidates = [...best.halvesOff]
      .map(([key, off]) => ({ key, ptId: key.split("|")[0], date: key.split("|")[1], slack: off.size }))
      .filter(({ key, ptId, date }) => {
        if (tried.has(key) || isSaturday(date) || !leanPt(staffById.get(ptId)) || daysWorked(ptId) < 2) return false;
        const today = best.result.schedule.filter((r) => r.date === date && r.pt_id === ptId);
        return today.some((r) => r.priority === 1) && today.every((r) => r.source === "auto");
      })
      .sort((a, b) => {
        const sa = staffById.get(a.ptId);
        const sb = staffById.get(b.ptId);
        return (
          orderRank(sb) - orderRank(sa) ||
          daysWorked(b.ptId) - daysWorked(a.ptId) ||
          b.slack - a.slack ||
          countLevel3(a.ptId, input.abilities, shippingIds) - countLevel3(b.ptId, input.abilities, shippingIds) ||
          sa.name.localeCompare(sb.name, "zh-Hant") ||
          (a.date < b.date ? -1 : 1)
        );
      });
    if (candidates.length === 0) break;
    const { key } = candidates[0];
    tried.add(key);
    const attempt = lean(new Set([...daysOff, key]));
    const before = problems(best.result);
    // 只是把這天換給別人上（總半天數沒少）不算省到人力
    if (ptHalves(attempt.result) < ptHalves(best.result) && [...problems(attempt.result)].every((m) => before.has(m))) {
      daysOff.add(key);
      best = attempt;
    }
  }

  // 排班順序比時數（2026-11-21 Cynthia 決議）：同一組的 PT，排序後面的人（優先→一般→最後才排）半天數不能比前面的人多。
  // 例如進貨組每天只排一位、上午看出貨缺不缺人，出貨組二級的人要有三級的人在才能排，都會讓前面的人反而比較少。
  // 有這種情況時，兩人各拿一天對調（換不出差別時只把一天讓給前面的人）再排一次；
  // 沒有新的問題、總半天數沒變多、整體差距有變小才換。前面的人請假、登記半天、天數已滿換不了的就不動
  const swapOff = new Set();
  const swaps = [];
  const orderedPts = input.staff.filter((s) => s.is_active && leanPt(s));
  const registeredOff = (ptId, date) => input.availability.some((a) => a.pt_id === ptId && a.date === date && a.range === "全天休假");
  const halvesIn = (res, ptId, date) =>
    new Set(
      res.schedule
        .filter((r) => r.priority === 1 && r.pt_id === ptId && (!date || r.date === date))
        .map((r) => `${r.date}|${HALF_SLOTS.上午.includes(r.slot) ? "上午" : "下午"}`)
    ).size;
  const orderPairs = orderedPts.flatMap((hi) => orderedPts.filter((lo) => lo.primary_group === hi.primary_group && orderRank(hi) < orderRank(lo)).map((lo) => [hi, lo]));
  const orderGap = (res) => orderPairs.reduce((sum, [hi, lo]) => sum + Math.max(0, halvesIn(res, lo.id) - halvesIn(res, hi.id)), 0);
  const swapTried = new Set();
  let swapAttempts = 0;
  swapLoop: for (;;) {
    const res = best.result;
    const gapBefore = orderGap(res);
    if (gapBefore === 0) break;
    const workDates = (ptId) => [...new Set(res.schedule.filter((r) => r.priority === 1 && r.pt_id === ptId).map((r) => r.date))];
    const autoOnly = (ptId, date) => res.schedule.filter((r) => r.date === date && r.pt_id === ptId).every((r) => r.source === "auto");
    const free = (ptId, date) => !registeredOff(ptId, date) && !daysOff.has(`${ptId}|${date}`) && !swapOff.has(`${ptId}|${date}`);
    const pairs = orderPairs
      .filter(([hi, lo]) => halvesIn(res, hi.id) < halvesIn(res, lo.id))
      .sort(([h1, l1], [h2, l2]) => halvesIn(res, l2.id) - halvesIn(res, h2.id) - (halvesIn(res, l1.id) - halvesIn(res, h1.id)));
    for (const [hi, lo] of pairs) {
      // 讓出去的日子：後面的人上得比前面的人多、前面的人那天有空
      const give = workDates(lo.id)
        .filter((d) => !isSaturday(d) && autoOnly(lo.id, d) && autoOnly(hi.id, d) && free(hi.id, d) && halvesIn(res, hi.id, d) < halvesIn(res, lo.id, d))
        .sort((a, b) => halvesIn(res, lo.id, b) - halvesIn(res, hi.id, b) - (halvesIn(res, lo.id, a) - halvesIn(res, hi.id, a)) || (a < b ? -1 : 1));
      const back = workDates(hi.id)
        .filter((d) => !isSaturday(d) && autoOnly(hi.id, d) && free(lo.id, d) && !workDates(lo.id).includes(d))
        .sort((a, b) => halvesIn(res, hi.id, a) - halvesIn(res, hi.id, b) || (a < b ? -1 : 1));
      for (const dLo of give) {
        for (const dHi of [...back, null]) {
          const loKey = `${lo.id}|${dLo}`;
          const hiKey = dHi && `${hi.id}|${dHi}`;
          if (swapTried.has(`${loKey}|${hiKey}`)) continue;
          if (swapAttempts >= MAX_SWAP_TRIALS) break swapLoop;
          swapTried.add(`${loKey}|${hiKey}`);
          swapAttempts++;
          const attempt = lean(new Set([...daysOff, ...swapOff, loKey, ...(hiKey ? [hiKey] : [])]));
          const before = problems(res);
          if (orderGap(attempt.result) < gapBefore && ptHalves(attempt.result) <= ptHalves(res) && [...problems(attempt.result)].every((m) => before.has(m))) {
            swapOff.add(loKey);
            if (hiKey) swapOff.add(hiKey);
            swaps.push({ hi, lo, dLo, dHi });
            best = attempt;
            continue swapLoop;
          }
        }
      }
    }
    break;
  }

  const { result, halvesOff, idleHalf } = best;
  const dayLabel = (ptId, date) => `${date}（週${WEEKDAY_NAMES[getWeekdayIndex(date)]}）${staffById.get(ptId).name}`;
  for (const { hi, lo, dLo, dHi } of swaps) {
    const why = "排班順序前面的人時數不比後面的人少";
    if (dHi) result.warnings.push({ type: "day_off", date: dHi, ptId: hi.id, message: `排班順序：${dayLabel(hi.id, dHi)} 這天換給 ${lo.name} 上，${hi.name} 改上 ${dLo}（${why}），可以自己調整` });
    result.warnings.push({ type: "day_off", date: dLo, ptId: lo.id, message: `排班順序：${dayLabel(lo.id, dLo)} 這天換給 ${hi.name} 上（${why}），可以自己調整` });
  }
  for (const key of daysOff) {
    const [ptId, date] = key.split("|");
    const why = orderRank(staffById.get(ptId)) === ORDER_RANK.最後 ? "（排班順序：最後才排）" : "";
    result.warnings.push({
      type: "day_off",
      date,
      ptId,
      message: `人力精實：${dayLabel(ptId, date)} 這天人力有多，其他人排得下，系統安排這天休假${why}，可以自己調整`,
    });
  }
  for (const [key, off] of halvesOff) {
    if (daysOff.has(key) || swapOff.has(key)) continue;
    const [ptId, date] = key.split("|");
    const staffRow = staffById.get(ptId);
    const halves = [...off].join("、");
    const worksToday = result.schedule.some((r) => r.date === date && r.pt_id === ptId && r.priority === 1);
    let message;
    if (idleHalf.has(key)) message = worksToday ? `${halves}沒有排到工作，系統安排${halves}休假` : "沒有排到工作，系統安排這天休假";
    else if (morningSupportPt(staffRow)) message = "上午出貨已經由出貨組排滿，不用進貨組支援，系統安排上午休假、下午做進貨";
    else message = `${!worksToday ? "整天出貨都排滿了，系統安排這天休假" : `${halves}出貨已經排滿，系統安排${halves}休假`}（出貨組不排去做進貨）`;
    result.warnings.push({ type: "day_off", date, ptId, message: `人力精實：${dayLabel(ptId, date)} ${message}，可以自己調整` });
  }
  return result;
}

function generateWeekScheduleOnce(input) {
  const ctx = buildContext(input);
  const weekDates = getWeekDates(input.weekStart);
  const printerPosition = ctx.positions.find((p) => p.name === "印訂單");

  // 先放進手動鎖定的格子，後面所有自動排班都在它們「之外」重新計算
  applyLockedRows(ctx, input);
  const rotation = computePrinterRotation(input, ctx);
  reserveRequestedTasks(ctx, weekDates, rotation);

  for (const priorityDate of weekDates.slice(0, 6)) {
    const info = isPriorityShippingDay(priorityDate, ctx.specialDates);
    if (info.isPriority) {
      ctx.priorityDaysFound.push({ date: priorityDate, reason: info.reason, extraHeadcount: info.extraHeadcount });
    }
  }
  // 春節的出貨優先日規則還沒定案：先照連假 4 天以上處理（連假後 2 個上班日），另外提醒
  if (weekDates.some((d) => isPriorityShippingDay(d, ctx.specialDates).springFestival)) {
    ctx.warnings.push({ type: "info", date: input.weekStart, message: "春節後出貨優先日規則待確認（目前先照連假 4 天以上：連假後 2 個上班日都是出貨優先日）" });
  }
  if (ctx.ptMaxDays < PT_MAX_DAYS) {
    ctx.warnings.push({
      type: "info",
      date: input.weekStart,
      message: `本週有 ${PT_MAX_DAYS - ctx.ptMaxDays} 天放假，PT 每人最多排 ${ctx.ptMaxDays} 天（週六B組最多 ${PT_MAX_DAYS} 天）`,
    });
  }
  if (ctx.priorityDaysFound.length > 0) {
    ctx.warnings.push({
      type: "priority_day",
      date: input.weekStart,
      message: `本週出貨優先日：${ctx.priorityDaysFound.map((d) => `${d.date}（${d.reason}）`).join("、")}`,
    });
  } else {
    ctx.warnings.push({ type: "priority_day", date: input.weekStart, message: "本週沒有出貨優先日" });
  }

  // 第六次補充決議：先排週六、再排平日。週六能配合的人比較少，先確保週六排得出來；
  // 被排到週六的 PT，週六會先算進每週 4 天上限，平日就少一天可排。
  const processingOrder = [...weekDates.filter(isSaturday), ...weekDates.filter((d) => !isSaturday(d))];
  // 第十四次補充決議：平日的國定假日完全不排（出貨、進貨、任務、印單都沒有，也不跳缺人提醒）
  const workingWeekdays = weekDates.filter((d) => !isSaturday(d) && !isSunday(d) && isWorkingDay(d, ctx.specialDates));
  for (const date of processingOrder) {
    if (isSunday(date)) continue; // 週日店休，不排班
    if (isHolidayDate(date, ctx.specialDates)) {
      ctx.warnings.push({
        type: "info",
        date,
        message: `${date}（週${WEEKDAY_NAMES[getWeekdayIndex(date)]}）是國定假日，不排班${isSaturday(date) ? "（這週沒有週六班，週六輪流也不往前推）" : ""}`,
      });
      if (isSaturday(date)) {
        planPreferredPositions(ctx, workingWeekdays, rotation);
        planInboundPtDays(ctx, workingWeekdays, rotation, input);
        planPtDaysOff(ctx, workingWeekdays, rotation);
      }
      continue;
    }

    if (isSaturday(date)) {
      // 注意：週六不套用 ensureFullTimeWorked。週六本來就是票2決議第八條訂出來的
      // 「固定 4 人（1正職+3PT）」小隊，不是「今天登記可上班的正職全部都要上工」
      // ——這跟平日「正職一定要上工」的保底規則是兩回事，套用下去反而會把週六
      // 其他沒被排進這 4 人小隊、但剛好也登記可上班的正職硬塞進來，破壞這條
      // 已經確定不能動的週六規則。週六唯一需要保底的只有「這 1 位正職湊不湊得到」，
      // 那已經在 assignSaturday 內用 fallbackFullTime／「湊不滿4人」警示處理過了。
      assignSaturday(ctx, date, resolvePrinterForDate(rotation, date, ctx));
    } else {
      const info = isPriorityShippingDay(date, ctx.specialDates);
      const printerId = resolvePrinterForDate(rotation, date, ctx);
      const printerHandledSlots = new Set();
      for (const slot of ["上午出訂單前", "下午出訂單前"]) {
        // 這個時段的印訂單已經被手動鎖定（不管鎖的是誰）就不重複排
        if (currentPriorityCount(ctx, date, slot, printerPosition.id) > 0) {
          printerHandledSlots.add(slot);
        } else if (printerId && !isAssignedThisSlot(ctx, date, slot, printerId) && !hasBackupHere(ctx, date, slot, printerId, printerPosition.id)) {
          commitAssignment(ctx, date, slot, printerPosition, printerId, 1);
          printerHandledSlots.add(slot);
        }
        // 印單人這個時段被手動鎖在別的崗位時，印訂單留給下面的一般流程照基準人數補
      }
      const skip = printerHandledSlots.size > 0 ? new Set([printerPosition.id]) : new Set();
      // assignSlot 內部在每個時段結束時都會呼叫一次 assignBackups()，所以這裡不需要
      // 另外再跑一次備援（跑兩次會重複產生備援列）
      for (const slot of SLOTS) {
        const slotSkip = printerHandledSlots.has(slot) ? new Set([printerPosition.id]) : new Set();
        assignSlot(ctx, date, slot, info.isPriority, info.extraHeadcount, slotSkip);
      }
      // 【修正 1】正常流程跑完後，保底檢查今天所有正職是不是都真的被排到工作了
      alignInboundSupport(ctx, date);
      ensureFullTimeWorked(ctx, date, SLOTS, skip, info.isPriority);
      // 【第八～十次補充決議】出貨崗位排完後，還沒事做的 PT（跟進貨組正職）補去處理進貨
      fillIdleInbound(ctx, date);
      // 第十四次補充決議：任務最後才排（固定任務 → 本週任務）
      processTemplatesForDay(ctx, date);
      processRequestsForDay(ctx, date);
    }

    // 更新本週已使用天數 + 算人力過剩（手動鎖定的日子一開始就算過了，不重複加）
    for (const s of ctx.activeStaff) {
      const hasAnyRowToday = ctx.scheduleRows.some((r) => r.date === date && r.pt_id === s.id && r.priority === 1);
      const alreadyCounted = ctx.lockedDaysByPt.has(s.id) && ctx.lockedDaysByPt.get(s.id).has(date);
      if (hasAnyRowToday && !alreadyCounted) {
        ctx.ptDaysUsedThisWeek.set(s.id, (ctx.ptDaysUsedThisWeek.get(s.id) || 0) + 1);
      }
    }
    markSurplus(ctx, date);

    // 週六排完、平日開始之前：輪到週六的正職先挑好平日休假，再把有優先人選的崗位整週排好（第十次補充決議），
    // 最後替上班天數超過上限的 PT 挑好休假日，讓每天人力平均
    if (isSaturday(date)) {
      planFullTimeDaysOff(ctx, workingWeekdays, rotation, date);
      planPreferredPositions(ctx, workingWeekdays, rotation);
      planInboundPtDays(ctx, workingWeekdays, rotation, input);
      planPtDaysOff(ctx, workingWeekdays, rotation);
    }
  }
  warnUnplacedRequests(ctx, weekDates);

  validateLockedBackupsAfterFill(ctx);
  validateFullTimeDays(ctx, weekDates);

  // 排班是週六先排，輸出照日期、時段排好，方便閱讀跟比對
  const slotIndex = (s) => SLOTS.indexOf(s);
  const schedule = [...ctx.scheduleRows].sort((a, b) =>
    a.date !== b.date ? (a.date < b.date ? -1 : 1) : slotIndex(a.slot) - slotIndex(b.slot)
  );
  return {
    schedule,
    warnings: ctx.warnings,
    saturdayRotation: ctx.saturdayRotation,
    fillTrace: ctx.fillTrace,
    preferredPlan: ctx.preferredPlan,
    targets: Object.fromEntries(ctx.slotTargets), // date|slot|positionId -> 目標人數（驗證、畫面用）
    taskLog: ctx.taskLog,
    printerPlan: {
      thirdDay: rotation.thirdDay,
      thirdDayReason: rotation.thirdDayReason,
      assignments: Object.fromEntries(rotation.assignments),
    },
  };
}

// ----------------------------------------------------------------------------
// 十八、對外輸出
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// 十九、檢查目前的班表（GitHub issue #5：提醒即時計算、不存資料庫）
//
// 週排班表每次打開都用這個算提醒：不排人、不改任何格子，只照目前存的班表檢查缺人、不符合規則、
// 任務、正職第三天、有空沒排到、沒登記可上班時間。提醒格式跟 generateWeekSchedule 一樣。
// ----------------------------------------------------------------------------

function checkSaturdayCrew(ctx, date) {
  for (const name of ["印訂單", "撿貨", "包裝", "無包裝出貨"]) {
    const p = ctx.positions.find((x) => x.name === name);
    if (!p) continue;
    const ownSlots = ctx.slotsForPosition.get(p.id) || [];
    const covered = ctx.scheduleRows.some(
      (r) => r.date === date && r.priority === 1 && r.position_id === p.id && ownSlots.includes(r.slot)
    );
    if (!covered) {
      ctx.warnings.push({
        type: "shortage",
        date,
        positionId: p.id,
        message: `${date}（週六）必排崗位「${p.name}」沒有排到人（${ownSlots.join("／")}）`,
      });
    }
  }
  const crew = [...new Set(ctx.scheduleRows.filter((r) => r.date === date && r.priority === 1).map((r) => r.pt_id))]
    .map((id) => ctx.activeStaff.find((s) => s.id === id))
    .filter(Boolean);
  const ftCount = crew.filter((s) => s.employment_type === "正職").length;
  const ptCount = crew.filter((s) => s.employment_type === "PT").length;
  if (ftCount < 1 || ptCount < SATURDAY_PT_COUNT) {
    const parts = [];
    if (ftCount < 1) parts.push("正職 0/1 位");
    if (ptCount < SATURDAY_PT_COUNT) parts.push(`PT ${ptCount}/${SATURDAY_PT_COUNT} 位`);
    ctx.warnings.push({
      type: "shortage",
      date,
      message: `${date}（週六）沒有湊滿 ${1 + SATURDAY_PT_COUNT} 人（1 正職＋${SATURDAY_PT_COUNT} PT），目前 ${parts.join("、")}`,
    });
  }
}

function checkTasksForDay(ctx, date) {
  for (const t of templatesOn(ctx, date)) {
    const position = ctx.allPositionById.get(t.position_id);
    const doing = (id) =>
      ctx.scheduleRows.some((r) => r.date === date && r.slot === t.slot && r.pt_id === id && r.position_id === t.position_id);
    if (doing(t.pt_id) || (t.substitute_pt_id && doing(t.substitute_pt_id))) continue;
    // 負責人那個時段有別的主要工作（例如印單）：照規則不排他做、也不找代班
    if (isAssignedThisSlot(ctx, date, t.slot, t.pt_id)) continue;
    const person = ctx.activeStaff.find((s) => s.id === t.pt_id);
    if (!person) continue;
    const label = `${taskDayLabel(date)} ${t.slot}「${position.name}」`;
    const sub = t.substitute_pt_id ? ctx.activeStaff.find((s) => s.id === t.substitute_pt_id) : null;
    const message = registeredForSlot(ctx, t.pt_id, date, t.slot)
      ? `${label}：固定任務的 ${person.name} 沒有排到，請手動安排`
      : `${label}：${person.name} 請假／沒空，${sub ? `代班的 ${sub.name} 也沒有排到` : "沒有設定代班人員"}，這一格留空，請手動安排`;
    ctx.warnings.push({ type: "task", date, slot: t.slot, positionId: position.id, message });
  }

  for (const req of ctx.taskRequests.filter((r) => r.date === date)) {
    const position = ctx.allPositionById.get(req.position_id);
    if (!position || position.is_active === false) continue;
    const label = `${taskDayLabel(date)} ${req.slot}「${position.name}」`;
    const placed = ctx.scheduleRows
      .filter((r) => r.date === date && r.slot === req.slot && r.position_id === position.id)
      .map((r) => r.pt_id);
    for (const id of requestNamedIds(req)) {
      if (placed.includes(id)) continue;
      const name = lookupStaffName(ctx, id);
      const current = ctx.scheduleRows.find((r) => r.date === date && r.slot === req.slot && r.pt_id === id && r.priority === 1);
      if (current) {
        const pos = ctx.allPositionById.get(current.position_id);
        const what = pos && pos.group === GROUP_SHIPPING ? "出貨/印單" : `「${current.position_name}」`;
        ctx.warnings.push({ type: "task", date, slot: req.slot, ptId: id, positionId: position.id, message: `${label}：指定的 ${name} 那個時段已排${what}，請手動調整` });
      } else if (!registeredForSlot(ctx, id, date, req.slot)) {
        ctx.warnings.push({ type: "task", date, slot: req.slot, ptId: id, positionId: position.id, message: `${label}：指定的 ${name} 請假、那個時段沒登記上班，這個位子留空，請手動調整` });
      }
    }
    const missing = Math.max(0, (req.headcount || 1) - placed.length);
    if (missing > 0) {
      ctx.warnings.push({ type: "task_manual", date, slot: req.slot, positionId: position.id, message: `${label} 需要安排 ${missing} 人，請手動指定` });
    }
  }
}

function checkWeekSchedule(input) {
  const ctx = buildContext(input);
  const weekDates = getWeekDates(input.weekStart);

  for (const r of input.currentWeekSchedule || []) {
    const position = ctx.allPositionById.get(r.position_id);
    const priority = r.priority || 1;
    if (priority === 1 && isAssignedThisSlot(ctx, r.date, r.slot, r.pt_id)) {
      ctx.warnings.push({
        type: "locked",
        date: r.date,
        slot: r.slot,
        ptId: r.pt_id,
        message: `不符合規則：${lookupStaffName(ctx, r.pt_id)} ${r.date} ${r.slot} 同時排在兩個崗位（第一任務重複）`,
      });
    }
    ctx.scheduleRows.push({
      date: r.date,
      slot: r.slot,
      position_id: r.position_id,
      position_name: position ? position.name : r.position_id,
      pt_id: r.pt_id,
      pt_name: lookupStaffName(ctx, r.pt_id),
      priority,
      source: r.source,
    });
    if (priority === 1) markAssignedThisSlot(ctx, r.date, r.slot, r.pt_id);
    if (!ctx.lockedDaysByPt.has(r.pt_id)) ctx.lockedDaysByPt.set(r.pt_id, new Set());
    ctx.lockedDaysByPt.get(r.pt_id).add(r.date);
  }
  for (const [ptId, days] of ctx.lockedDaysByPt) ctx.ptDaysUsedThisWeek.set(ptId, days.size);

  validateLockedRows(ctx, ctx.scheduleRows, { prefix: "不符合規則", suffix: "" });
  for (const r of ctx.scheduleRows.filter((x) => x.priority === 1)) {
    if (getLevel(r.pt_id, r.position_id, ctx.abilities) !== 2) continue;
    const withLevel3 = ctx.scheduleRows.some(
      (x) => x.date === r.date && x.slot === r.slot && x.position_id === r.position_id && getLevel(x.pt_id, r.position_id, ctx.abilities) === 3
    );
    if (!withLevel3) {
      ctx.warnings.push({
        type: "locked",
        date: r.date,
        slot: r.slot,
        positionId: r.position_id,
        ptId: r.pt_id,
        message: `不符合規則：${r.pt_name} ${r.date} ${r.slot}「${r.position_name}」—能力二級，這個崗位這個時段沒有三級的人陪同`,
      });
    }
  }
  validateLockedBackupsAfterFill(ctx, { allRows: true });
  validateFullTimeDays(ctx, weekDates);

  const idleByDate = {};
  for (const date of weekDates) {
    if (isSunday(date) || isHolidayDate(date, ctx.specialDates)) continue;
    const working = (id) => ctx.scheduleRows.some((r) => r.date === date && r.pt_id === id && r.priority === 1);

    if (isSaturday(date)) {
      checkSaturdayCrew(ctx, date);
    } else {
      const info = isPriorityShippingDay(date, ctx.specialDates);
      const weekday = getWeekdayIndex(date);
      for (const slot of SLOTS) {
        const inSlot = ctx.positions.filter((p) => (ctx.slotsForPosition.get(p.id) || []).includes(slot));
        const targets = new Map();
        for (const p of inSlot) targets.set(p.id, baseTarget(p, ctx, info.isPriority, info.extraHeadcount, date, slot));
        // 處理進貨的人數規則跟 assignSlot 一樣：出訂單後不設人數；週一週二出訂單前合計 2 人
        const inbound = inSlot.filter((p) => p.group === GROUP_INBOUND);
        if (!NON_SHIPPING_SLOTS.includes(slot)) {
          for (const p of inbound) targets.set(p.id, 0);
        } else if (weekday <= 1) {
          let remaining = 2;
          for (const p of [...inbound].sort((a, b) => (a.name === "處理進貨" ? -1 : b.name === "處理進貨" ? 1 : 0))) {
            const want = Math.min(remaining, normalHeadcount(ctx, p.id, slot));
            targets.set(p.id, want);
            remaining -= want;
          }
        }
        for (const p of inSlot) {
          const target = targets.get(p.id) || 0;
          const filled = currentPriorityCount(ctx, date, slot, p.id);
          if (filled < target) {
            ctx.warnings.push({ type: "shortage", date, slot, positionId: p.id, target, message: `${date} ${slot} ${p.name}：需要 ${target} 人，只排到 ${filled} 人` });
          }
        }
      }
      for (const s of ctx.activeStaff) {
        if (s.employment_type !== "正職" || !autoScheduleOk(s, date) || onLeave(ctx, s.id, date) || working(s.id)) continue;
        if (!isUnderWeeklyCap(s.id, s, ctx, date) || hasTemplateWork(ctx, s, date)) continue;
        ctx.warnings.push({ type: "shortage", date, ptId: s.id, message: `${date}：正職 ${s.name} 當天有上班，但沒有排任何工作（正職一定要上工）` });
      }
      checkTasksForDay(ctx, date);
      checkInboundPtDay(ctx, date);
      checkShippingStaffOnInbound(ctx, date);
    }

    // 有空沒排到的人、這天沒登記可上班時間的人
    idleByDate[date] = [];
    for (const s of ctx.activeStaff) {
      if (!autoScheduleOk(s, date) || (isSaturday(date) && !canWorkSaturday(s))) continue;
      const avail = getAvailability(s.id, date, ctx.availability);
      if (!avail) ctx.warnings.push({ type: "missing_availability", date, ptId: s.id, message: `${s.name} 在 ${date} 沒有登記可上班時間` });
      if (onLeave(ctx, s.id, date)) continue;
      if (!working(s.id)) {
        const atCap = !isUnderWeeklyCap(s.id, s, ctx, date);
        idleByDate[date].push({ ptId: s.id, name: s.name, atCap });
        if (!isSaturday(date) && s.employment_type === "PT" && !atCap) {
          ctx.warnings.push({ type: "surplus", date, ptId: s.id, message: `${s.name} ${date} 有空，但整天沒有排到工作` });
        }
        continue;
      }
      // 上班當天空著的時段：PT、正職都列（正職的非出貨時段照規則留給 Cynthia 手動安排，2026-10-25 決議放在參考提醒）
      if (isSaturday(date)) continue;
      for (const slot of SLOTS) {
        if (inboundSupportGap(ctx, s, date, slot)) continue;
        if (isAvailableForSlotToday(s.id, date, slot, ctx) && !isAssignedThisSlot(ctx, date, slot, s.id)) {
          ctx.warnings.push({ type: "surplus", date, slot, ptId: s.id, message: `${s.name} ${date} ${slot} 沒有工作` });
        }
      }
    }
  }
  warnUnplacedRequests(ctx, weekDates);
  checkScheduleOrder(ctx, weekDates);

  // 正職第三天：原本就沒有第三天、而且目前週二～週五沒有任何正職印單，才提醒
  const before = ctx.warnings.length;
  computePrinterRotation(input, ctx);
  const rotationWarnings = ctx.warnings.splice(before);
  const printer = ctx.positions.find((p) => p.name === "印訂單");
  const fullTimePrintsMidweek = weekDates.slice(1, 5).some((d) =>
    ctx.scheduleRows.some(
      (r) =>
        r.date === d &&
        r.priority === 1 &&
        printer &&
        r.position_id === printer.id &&
        (ctx.activeStaff.find((s) => s.id === r.pt_id) || {}).employment_type === "正職"
    )
  );
  for (const w of rotationWarnings) if (w.type === "manual" && !fullTimePrintsMidweek) ctx.warnings.push(w);

  const seen = new Set();
  const warnings = ctx.warnings.filter((w) => !seen.has(w.message) && seen.add(w.message));
  return { warnings, idleByDate };
}

export { generateWeekSchedule, checkWeekSchedule, isPriorityShippingDay, campaignOn, isNormalDay, getWeekDates, getWeekdayIndex, isHolidayDate };
