// 新版排班（時數制）：規則見根目錄「新版排班規則（時數制）.md」。還沒接到網頁，切換前只用來試排比對。
//
// 一天切成 30 分鐘的格子（8:30-12:30、13:30-17:30，午休不排），每個崗位每天有「最高可以安排的時數」，
// 系統依序把人排進格子，排到上限為止：
//   1. 本週任務（處理批發訂單）指定的人先放
//   2. 印訂單：內勤（主要崗位是內勤窗口的正職）先印，不行再找會印的正職
//   3. 正職：主要崗位可以做的時間全部排他，其他時間排到他會做、還沒排滿的崗位。兩位正職不同時做同一個崗位，
//      都會做的崗位（出貨）一人上午、一人下午分著帶，每兩天輪流誰上午
//   4. PT 照排班順序（優先 → 一般 → 最後才排）一個一個排班：一天一段、3～6 小時、整段都要有工作，
//      先排主要崗位，不夠再支援其他會做的崗位（三級優先）；班跨過午休時午休前後各至少 2 小時
//   5. 車趟的人週一到週五每天上班（不受每週時數上限）。他的另一個主要崗位（箱出貨）是三級時平日最先排他，
//      箱出貨先給他（2026-11-27 Cynthia 決議）；是二級時要有三級的人在才能做，排在最後。
//      其他崗位都滿了時，只排車趟那一小時也照樣上班
//   一天裡換到下一個崗位後不再回到前面做過的崗位（不會跳去別的工作半小時又跳回來），一天最多兩個崗位
//   6. 還有剩的零頭時數：已經上班、還沒到 6 小時的 PT 照排班順序把班往前或往後延長來補
//   7. 整週排好後，有設「同時至少幾人」的崗位（出貨）再調一次，讓 PT 補到只有一個人的時段，或正職上午、下午做的事對調；
//      時數不夠整天兩人時，上午、下午各至少 2 小時兩人
// 週六：1 位正職輪流（離上次上週六最久的先，只在會做週六工作的正職裡輪），那週另外休一個平日
// （主要崗位沒有別的正職能代的人先不補休）；PT 照 B組、A組交錯、離上次上週六最久的先。
import { getWeekDates, getWeekdayIndex, isPriorityShippingDay, campaignOn, isNormalDay, isHolidayDate } from "./scheduleLogic.js";

const toMin = (t) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
const fmt = (m) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
const BLOCK = 30;
const MORNING_BLOCKS = Array.from({ length: 8 }, (_, i) => toMin("08:30") + i * BLOCK);
const AFTERNOON_BLOCKS = Array.from({ length: 8 }, (_, i) => toMin("13:30") + i * BLOCK);
const ALL_BLOCKS = [...MORNING_BLOCKS, ...AFTERNOON_BLOCKS];
// 「日期|崗位」「格子|崗位」這種 key 每次排班要組幾百萬次，記住組好的字串重複用（字串一樣，只是不用重組）
const keyCache = new Map();
function k2(a, b) {
  let m = keyCache.get(a);
  if (!m) keyCache.set(a, (m = new Map()));
  let k = m.get(b);
  if (k === undefined) m.set(b, (k = `${a}|${b}`));
  return k;
}
const RANGE_BLOCKS = { 全天: ALL_BLOCKS, 只上午: MORNING_BLOCKS, 只下午: AFTERNOON_BLOCKS, 全天休假: [] };
const PT_MIN_BLOCKS = 6; // 3 小時
const PT_MAX_BLOCKS = 12; // 6 小時
// PT 一週最多上 5 天，第 6 天算休息日要付加班費（2026-11-29 Cynthia）
const PT_MAX_DAYS = 5;
// 班跨過午休時，午休前、午休後各至少 2 小時（不要早上來半小時就午休，2026-11-27 Cynthia）
const LUNCH_SIDE_MIN_BLOCKS = 4;
const LUNCH_START = toMin("12:30");
const lunchOk = (blocks) => {
  const morning = blocks.filter((b) => b < LUNCH_START).length;
  const afternoon = blocks.length - morning;
  return morning === 0 || afternoon === 0 || (morning >= LUNCH_SIDE_MIN_BLOCKS && afternoon >= LUNCH_SIDE_MIN_BLOCKS);
};
const ORDER_RANK = { 優先: 0, 一般: 1, 最後: 2 };
const WEEKDAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"];
// 舊版時段對到新版時間（本週任務還是用舊時段登記）
const OLD_SLOT_TIMES = {
  上午出訂單前: ["08:30", "09:00"],
  上午出訂單後: ["09:00", "12:30"],
  下午出訂單前: ["13:30", "14:30"],
  下午出訂單後: ["14:30", "17:30"],
  出貨完成後: null,
};

function hoursKey(date, specialDates) {
  const wd = getWeekdayIndex(date);
  // 週六碰到電商檔期照檔期時數、平日的工作時段排（雙12 週六就出貨，2026-11-30 Cynthia）；下週一照舊順延加人
  if (wd === 5) return campaignOn(date, specialDates) && !isNormalDay(date, specialDates) ? "hours_event" : "hours_saturday";
  if (isPriorityShippingDay(date, specialDates).isPriority) return "hours_event";
  return ["hours_monday", "hours_tuesday", "hours_wednesday", "hours_thursday", "hours_friday"][wd];
}

// 週六有另外設可以做的時間就用週六的（2026-11-28：無包裝出貨週六從早上開始）
function windowBlocks(position, saturday) {
  const windows = (saturday && position.saturday_windows) || position.work_windows || [];
  return ALL_BLOCKS.filter((b) => windows.some(([s, e]) => b >= toMin(s) && b + BLOCK <= toMin(e)));
}

function scheduleOnce(input) {
  const extraOff = input.extraDaysOff || new Set(); // 整週調整時，試著讓某人某天不排；`${ptId}|shorten`＝讓他每天少排一點
  const weekDates = getWeekDates(input.weekStart).slice(0, 6);
  const openDates = weekDates.filter((d) => !isHolidayDate(d, input.specialDates));
  const positions = input.positions.filter((p) => p.is_active !== false);
  const posById = new Map(positions.map((p) => [p.id, p]));
  const weekdayWindow = new Map(positions.map((p) => [p.id, new Set(windowBlocks(p, false))]));
  const saturdayWindow = new Map(positions.map((p) => [p.id, new Set(windowBlocks(p, true))]));
  // 每格都會查，先算好哪天是週六，不然光算星期幾就佔掉三成時間
  const saturdayDates = new Set(weekDates.filter((d) => getWeekdayIndex(d) === 5 && !(campaignOn(d, input.specialDates) && !isNormalDay(d, input.specialDates))));
  const win = (posId, date) => (saturdayDates.has(date) ? saturdayWindow : weekdayWindow).get(posId);
  const staff = input.staff.filter((s) => s.is_active);
  const staffById = new Map(staff.map((s) => [s.id, s]));
  const levelMap = new Map();
  for (const a of input.abilities) {
    if (!levelMap.has(a.pt_id)) levelMap.set(a.pt_id, new Map());
    levelMap.get(a.pt_id).set(a.position_id, a.level);
  }
  const level = (ptId, posId) => levelMap.get(ptId)?.get(posId) ?? 1;
  const availMap = new Map(input.availability.map((a) => [k2(a.pt_id, a.date), a]));
  const isFullTime = (s) => s.employment_type === "正職";
  const fullTimers = staff.filter(isFullTime);
  // PT 每週不設上限（2026-11-28 Cynthia：時數由崗位上限決定，不限每人每週幾小時）
  const weeklyMaxBlocks = () => Infinity;
  const mainsMemo = new Map();
  const mains = (s) => {
    if (!mainsMemo.has(s.id)) mainsMemo.set(s.id, (s.main_position_ids || []).filter((id) => posById.has(id)));
    return mainsMemo.get(s.id);
  };
  const printer = positions.find((p) => p.name === "印訂單");
  const driverPos = positions.find((p) => p.name === "車趟");
  const officePos = positions.find((p) => p.name === "內勤窗口");
  const shippingPos = positions.find((p) => p.name === "出貨");
  // 專職內勤：主要崗位只有內勤窗口（許庭瑄）。主要崗位還有別的崗位的人（王瀞玉出貨＋內勤窗口）照一般正職排（2026-12-21 Cynthia 選 C）
  const officeOnly = (s) => !!officePos && mains(s).includes(officePos.id) && mains(s).every((id) => id === officePos.id || id === printer?.id);
  // 主要崗位全部是正職的崗位（出貨除外），正職請假時只能由別的正職代（Cynthia 2026-11-26）
  const fullTimeOnly = new Set(
    positions
      .filter((p) => p.id !== shippingPos?.id)
      .filter((p) => {
        const holders = staff.filter((s) => mains(s).includes(p.id));
        return holders.length > 0 && holders.every(isFullTime);
      })
      .map((p) => p.id),
  );
  const warnings = [];
  const dayLabel = (d) => `${d.slice(5).replace("-", "/")}（${WEEKDAY_NAMES[getWeekdayIndex(d)]}）`;

  // 狀態：每人每天每格排了什麼崗位、每個崗位每天還剩幾格可以排、每人本週排了幾格
  const grid = new Map(); // k2(date, ptId) -> Map(block -> posId)
  const remaining = new Map(); // k2(date, posId) -> 格數
  const cap = new Map();
  const weekBlocks = new Map(staff.map((s) => [s.id, 0]));
  // 每格都會查好幾次，先照日期、人分兩層記住，不用每次組字串查（restoreDay 換掉那天的資料時要清掉）
  const cellCache = new Map(); // date -> Map(ptId -> 同一個 Map)
  const cell = (date, ptId) => {
    let byPt = cellCache.get(date);
    if (!byPt) cellCache.set(date, (byPt = new Map()));
    let m = byPt.get(ptId);
    if (!m) {
      const k = k2(date, ptId);
      m = grid.get(k);
      if (!m) grid.set(k, (m = new Map()));
      byPt.set(ptId, m);
    }
    return m;
  };
  for (const d of openDates) {
    for (const p of positions) {
      const key = hoursKey(d, input.specialDates);
      // 檔期週六：「週六時數」填 0 的崗位照樣不做，空白才照檔期時數（箱出貨週六不做，2026-12-02 Cynthia）
      const saturdayOff = key === "hours_event" && getWeekdayIndex(d) === 5 && p.hours_saturday != null && Number(p.hours_saturday) === 0;
      const blocks = saturdayOff ? 0 : Math.floor(Number(p[key] ?? 0) * 2);
      remaining.set(k2(d, p.id), blocks);
      cap.set(k2(d, p.id), blocks);
    }
  }

  // 重排時正職補空檔不留下 PT 湊不成 3 小時的零頭（例如正職多半小時去做無包裝，剩 2.5 小時沒人能排，2026-11-28）
  let spareFragments = false;
  let boosted = new Set(); // 重排時調成最優先的崗位
  // 正職不同時做同一個崗位：出貨由正職輪流帶，一人上午、一人下午，讓正職喘口氣（2026-12-05 Cynthia）
  const fullTimeHalf = new Map(); // `${date}|${ptId}|${posId}` -> true 只做上午、false 只做下午
  // 正職別的工作都沒得做時（例如王瀞玉出貨換手、無包裝還沒開始的 13:30-14:30），可以跟另一位正職一起做，不要空著（2026-12-05 Cynthia）
  let fullTimeOverlapOk = false;
  const missingAvail = new Set();
  const availCache = new Map();
  const availableBlocks = (s, date) => {
    const k = k2(s.id, date);
    if (availCache.has(k)) return availCache.get(k);
    let blocks;
    if (extraOff.has(k)) blocks = [];
    else {
      const a = availMap.get(k);
      if (!a) missingAvail.add(k2(s.name, date));
      // 「自己填時間」只排那段時間裡（例如新人 10:30-11:30 才來，2026-11-29 Cynthia）
      if (a?.start_time && a.range !== "全天休假") blocks = ALL_BLOCKS.filter((b) => b >= toMin(a.start_time) && b + BLOCK <= toMin(a.end_time));
      else blocks = RANGE_BLOCKS[a?.range ?? "全天"] ?? [];
    }
    availCache.set(k, blocks);
    return blocks;
  };
  const onLeave = (s, date) => availableBlocks(s, date).length === 0;
  // 本人登記的可上班時間（不管整週調整時試著不排的日子）
  const registeredBlocks = (s, date) => {
    const a = availMap.get(k2(s.id, date));
    return a?.start_time && a.range !== "全天休假" ? ALL_BLOCKS.filter((b) => b >= toMin(a.start_time) && b + BLOCK <= toMin(a.end_time)) : (RANGE_BLOCKS[a?.range ?? "全天"] ?? []);
  };

  // 每天每格每個崗位排了幾個人（另外記三級的人數），邊排邊記，不用每次重算
  const occ = new Map(); // date -> Map(k2(block, posId) -> 人數)
  const occ3 = new Map();
  const dayMap = (m, date) => {
    if (!m.has(date)) m.set(date, new Map());
    return m.get(date);
  };
  const occAdd = (s, date, block, posId, delta) => {
    const k = k2(block, posId);
    const a = dayMap(occ, date);
    a.set(k, (a.get(k) || 0) + delta);
    if (level(s.id, posId) === 3) {
      const b = dayMap(occ3, date);
      b.set(k, (b.get(k) || 0) + delta);
    }
  };
  // 「上午、下午都要有人」的崗位：不用平分，但某一邊還沒人時，要留至少半小時給那一邊（2026-11-28 箱出貨）
  const isMorning = (b) => b < LUNCH_START;
  // 每格都會查，先照崗位、平日／週六把上午、下午的格子分好
  const halfKeys = new Map(); // date -> posId -> [上午格子的 key, 下午格子的 key]
  const halvesOf = (posId, date) => {
    let byPos = halfKeys.get(date);
    if (!byPos) halfKeys.set(date, (byPos = new Map()));
    let h = byPos.get(posId);
    if (!h) {
      const w = [...win(posId, date)];
      byPos.set(posId, (h = [w.filter(isMorning).map((b) => k2(b, posId)), w.filter((b) => !isMorning(b)).map((b) => k2(b, posId))]));
    }
    return h;
  };
  const splitsHalves = (p, date) => {
    if (!p.split_halves) return false;
    const [am, pm] = halvesOf(p.id, date);
    return am.length > 0 && pm.length > 0;
  };
  const halfUsed = (p, date, morning) => {
    const day = occ.get(date);
    if (!day) return 0;
    let sum = 0;
    for (const k of halvesOf(p.id, date)[morning ? 0 : 1]) sum += day.get(k) || 0;
    return sum;
  };
  const needsBothHalves = (p, date) => splitsHalves(p, date) && (cap.get(k2(date, p.id)) || 0) >= 2;
  const halfHasRoom = (p, date, block) => {
    if (!needsBothHalves(p, date)) return true;
    const other = halfUsed(p, date, !isMorning(block));
    return halfUsed(p, date, isMorning(block)) + other < cap.get(k2(date, p.id)) - (other === 0 ? 1 : 0);
  };
  const someoneLevel3At = (date, posId, block) => (occ3.get(date)?.get(k2(block, posId)) || 0) > 0;
  // 崗位設「同時至少幾人」：在時數上限內盡量讓每個時段都有這麼多人一起做（2026-12-03 Cynthia：出貨一個正職搭 PT，不要一個人做）
  const minStaff = (posId) => Math.max(0, Number(posById.get(posId)?.min_staff) || 0);
  const pairPositions = positions.filter((p) => minStaff(p.id) >= 2 && p.included_in_auto_schedule !== false);
  const underStaffed = (date, posId, block) => (occ.get(date)?.get(k2(block, posId)) || 0) < minStaff(posId);
  // 時數不夠整天都這麼多人時（例如週四、週五出貨 13 小時），上午、下午各至少 2 小時夠人，不要整個半天只有一人
  // （2026-12-04 Cynthia：時數不加，上下午 2+3 或 3+2）
  const HALF_PAIR_MIN_BLOCKS = 4;
  const halfPairTarget = (date, posId, morning) => {
    const W = [...win(posId, date)];
    const total = cap.get(k2(date, posId)) || 0;
    if (total >= W.length * minStaff(posId)) return 0;
    const extra = total - W.length * (minStaff(posId) - 1);
    return Math.max(0, Math.min(W.filter((b) => isMorning(b) === morning).length, HALF_PAIR_MIN_BLOCKS, Math.floor(extra / 2)));
  };
  const halfPaired = (date, posId, morning) => [...win(posId, date)].filter((b) => isMorning(b) === morning && !underStaffed(date, posId, b)).length;
  const halfPairShort = (date, posId) => [true, false].reduce((n, m) => n + Math.max(0, halfPairTarget(date, posId, m) - halfPaired(date, posId, m)), 0);
  // 人數不夠的格數：每格差幾人加總（那天這個崗位沒時數不算）；半天不到 2 小時夠人的，差一格算 100
  // 無包裝出貨要有人做到最後（物流 17:30 來收貨）：平日越晚做的人要越多，不要前面兩人重疊、後面沒人
  // （2026-12-09 Cynthia：12/16 陳語姍、黃依婷都 14:30 開始，16:30 以後沒人做無包裝）
  const tailPos = positions.find((p) => p.name === "無包裝出貨");
  const tailGap = (date) => {
    const n = [...win(tailPos.id, date)].sort((a, b) => a - b).map((b) => occ.get(date)?.get(k2(b, tailPos.id)) || 0);
    return n.reduce((sum, c, i) => sum + c - Math.min(...n.slice(i)), 0);
  };
  // 平日無包裝 14:30-17:30 每一格都要有人，不管幾個人做（2026-12-13 Cynthia：設同時至少 2 人後，12/15、12/16 兩人都 15:30 才開始，14:30-15:30 沒人）
  const tailHoles = (date) => {
    if (!tailPos || saturdayDates.has(date) || !(cap.get(k2(date, tailPos.id)) > 0)) return 0;
    let n = 0;
    for (const b of win(tailPos.id, date)) if (!(occ.get(date)?.get(k2(b, tailPos.id)) > 0)) n++;
    return n;
  };
  // 排超過崗位上限的格數（任務不算）：最後調整都不能讓它變多（2026-12-18 Cynthia：不要排超過每個崗位的上限時數）
  const overCap = (date) => positions.reduce((n, p) => n + (p.included_in_auto_schedule === false ? 0 : Math.max(0, -(remaining.get(k2(date, p.id)) || 0))), 0);
  // 出貨每個有人做的時段，至少一位是正職或 B組（週六多的那組）PT 帶（2026-12-13 Cynthia 選 A：每半小時都要有）
  // 人員設定有勾「出貨帶班」就只算勾的人（2026-12-23 Cynthia 選 A：王瀞玉、黃盈珊、李睿懷，黃依婷不算）
  const leadSet = staff.some((s) => s.shipping_lead);
  const isLead = (s) => (leadSet ? !!s.shipping_lead : isFullTime(s) || s.saturday_group === "多");
  const leadGapBlocks = (date) => {
    if (!shippingPos) return [];
    const out = [];
    for (const b of win(shippingPos.id, date)) {
      const here = staff.filter((x) => cell(date, x.id).get(b) === shippingPos.id);
      if (here.length && !here.some(isLead)) out.push(b);
    }
    return out;
  };
  let leadAware = false; // 只在最後補出貨帶班的人時，找班才優先補沒人帶的時段
  let tailAware = false; // 只在最後調無包裝時，找班才優先把無包裝排在越晚越好
  let pairAware = false; // 只在最後人數搭配時，找班才優先補人不夠的時段（一開始就這樣排會打亂排班順序）
  // 時數不夠整天都夠人時，早上人不夠的格子算兩倍，少的人盡量放到下午（2026-12-09 Cynthia：12/17 盡量不要讓早上只有一個人）
  const MORNING_SHORT_WEIGHT = 2;
  const pairDeficit = (date) =>
    pairPositions
      .filter((p) => (cap.get(k2(date, p.id)) || 0) > 0)
      .reduce(
        (n, p) =>
          n +
          100 * halfPairShort(date, p.id) +
          [...win(p.id, date)].reduce(
            (m, b) => m + (isMorning(b) ? MORNING_SHORT_WEIGHT : 1) * Math.max(0, minStaff(p.id) - (occ.get(date)?.get(k2(b, p.id)) || 0)),
            0,
          ),
        0,
      );
  const canDo = (s, posId, date, block, { ignoreRemaining = false, alone = false } = {}) => {
    const p = posById.get(posId);
    if (!p) return false;
    // 便宜的條件先查（不會做的崗位最多），每格都會查好幾次
    const lv = level(s.id, posId);
    if (lv < 2) return false;
    if (!win(posId, date).has(block)) return false;
    if (p.gender_restriction && p.gender_restriction !== s.gender) return false;
    if (!isFullTime(s) && fullTimeOnly.has(posId)) return false;
    // 內勤的人只做內勤（和印訂單），不排別的工作（2026-11-28 Cynthia）
    if (officeOnly(s) && posId !== officePos.id && posId !== printer?.id) return false;
    if (!ignoreRemaining && (remaining.get(k2(date, posId)) || 0) <= 0) return false;
    if (!ignoreRemaining && !halfHasRoom(p, date, block)) return false;
    if (lv === 2 && !alone && !someoneLevel3At(date, posId, block)) return false;
    if (isFullTime(s) && p.included_in_auto_schedule !== false && !fullTimeOverlapOk) {
      const half = fullTimeHalf.get(`${date}|${s.id}|${posId}`);
      if (half !== undefined && half !== isMorning(block)) return false;
      // 另一位正職是臨時指定的（例如王瀞玉學內勤）不算，原本的人照做（2026-12-21 Cynthia）
      if (fullTimers.some((x) => x.id !== s.id && grid.get(k2(date, x.id))?.get(block) === posId && !isPinned(date, x.id, block))) return false;
    }
    return true;
  };
  const assign = (s, date, block, posId) => {
    cell(date, s.id).set(block, posId);
    occAdd(s, date, block, posId, 1);
    remaining.set(k2(date, posId), (remaining.get(k2(date, posId)) || 0) - 1);
    weekBlocks.set(s.id, weekBlocks.get(s.id) + 1);
  };
  // 這格還能排的崗位裡，最「缺人」的：剩下的格數除以這格還有空、會做的人數（無包裝出貨、箱出貨這種會做的人少的崗位先補）
  const urgency = (posId, date, block) => {
    const left = remaining.get(k2(date, posId)) || 0;
    const p = posById.get(posId);
    const supply = staff.filter(
      (x) =>
        level(x.id, posId) >= 2 &&
        (!p.gender_restriction || p.gender_restriction === x.gender) &&
        (isFullTime(x) || !fullTimeOnly.has(posId)) &&
        !grid.get(k2(date, x.id))?.has(block) &&
        availableBlocks(x, date).includes(block),
    ).length;
    return (left / Math.max(1, supply)) * (boosted.has(posId) ? 100 : 1);
  };
  // 一天裡換到下一個崗位後，不再回到前面做過的崗位（不能出貨 → 箱出貨半小時 → 又回出貨，2026-11-27 Cynthia）；
  // 午休前後做同一個崗位不算。一個人一天最多兩個崗位（任務也算，2026-11-27 Cynthia；印訂單不算，
  // 2026-12-05 Cynthia：王瀞玉印訂單、上午出貨、下午無包裝，出貨下午給黃盈珊帶）。
  // 正職 9:00 以前做、之後沒再做的也不算（2026-12-05 Cynthia 選乙：黃盈珊上午帶出貨那天 8:30-9:00 先做半小時一倉）
  const MAX_POSITIONS_PER_DAY = 2;
  const ROTATE_DAYS = 2;
  const FULL_TIME_EARLY_END = toMin("09:00");
  const keepsSequence = (s, date, block, posId) => {
    const mine = cell(date, s.id);
    const runs = [];
    const late = new Set(); // 9:00 以後還有做的崗位
    let prev;
    const long = dayMaxBlocks(s) > PT_MAX_BLOCKS;
    for (const b of ALL_BLOCKS) {
      const id = b === block ? posId : mine.get(b);
      if (id === undefined) continue;
      // 每天時數超過 6 小時的人，臨時指定的格子不算換崗位（2026-12-23 Cynthia：李睿懷 10:30-11:30 帶阿信、13:30-14:00 箱出貨，其他時間出貨）
      if (long && b !== block && isPinned(date, s.id, b)) continue;
      if (id !== prev) runs.push((prev = id));
      if (b >= FULL_TIME_EARLY_END) late.add(id);
    }
    const earlyOnly = (id) => isFullTime(s) && !late.has(id);
    const counted = runs.filter((id) => id !== printer?.id && !earlyOnly(id));
    // 每天時數設超過 6 小時的 PT 可以回到做過的崗位一次（2026-12-23 Cynthia：李睿懷上午出貨、下午箱出貨、再回出貨）
    if (dayMaxBlocks(s) > PT_MAX_BLOCKS) return new Set(counted).size <= MAX_POSITIONS_PER_DAY && counted.length <= MAX_POSITIONS_PER_DAY + 1;
    return new Set(runs).size === runs.length && counted.length <= MAX_POSITIONS_PER_DAY;
  };
  const autoPositionIds = positions.filter((p) => p.included_in_auto_schedule !== false).map((p) => p.id);
  // 這格可以排的崗位，照優先順序：主要崗位（最缺人的先）→ 其他會做的崗位（三級先）
  const positionOptions = (s, date, block, preferred) => {
    const options = (list) => {
      const ok = list.filter((id) => canDo(s, id, date, block) && keepsSequence(s, date, block, id));
      if (ok.length < 2) return ok;
      const u = new Map(ok.map((id) => [id, urgency(id, date, block)]));
      return ok.sort((a, b) => u.get(b) - u.get(a));
    };
    const others = options(autoPositionIds.filter((id) => !preferred.includes(id)));
    return [...options(preferred), ...others.filter((id) => level(s.id, id) === 3), ...others.filter((id) => level(s.id, id) !== 3)];
  };
  const pickPosition = (s, date, block, preferred) => positionOptions(s, date, block, preferred)[0] ?? null;

  // ── 週六輪流：離上次上週六最久的先（從來沒上過的最先）
  const lastSaturday = new Map();
  for (const r of input.pastSchedule || []) {
    if (getWeekdayIndex(r.date) !== 5) continue;
    if ((lastSaturday.get(r.pt_id) || "") < r.date) lastSaturday.set(r.pt_id, r.date);
  }
  const bySaturdayRotation = (a, b) =>
    (lastSaturday.get(a.id) || "").localeCompare(lastSaturday.get(b.id) || "") || a.name.localeCompare(b.name, "zh-Hant");
  const saturday = openDates.find((d) => getWeekdayIndex(d) === 5);
  const fullTimeDayOff = new Map(); // ptId -> date
  let saturdayFullTime = null;
  if (saturday) {
    // 只在會做週六工作的正職裡輪流：週六有時數的崗位（印訂單除外）至少二級，不然整天沒事做（例如只會內勤窗口的人）
    const saturdayWork = positions.filter((p) => p.id !== printer?.id && (cap.get(k2(saturday, p.id)) || 0) > 0);
    saturdayFullTime =
      staff
        .filter((s) => isFullTime(s) && s.can_work_saturday && !onLeave(s, saturday))
        .filter((s) => saturdayWork.some((p) => level(s.id, p.id) >= 2))
        .sort(bySaturdayRotation)[0] ?? null;
    // 主要崗位沒有別的正職能代的人（例如只有許庭瑄會內勤窗口），週六上班先不補休，免得那個平日整天沒人（2026-11-27 Cynthia）
    const irreplaceable = (s) =>
      mains(s).some((id) => fullTimeOnly.has(id) && !staff.some((x) => x.id !== s.id && isFullTime(x) && level(x.id, id) >= 2));
    // 試排頁選「補班」：補休日存成週六那天，這週週一到週五照常上班（2026-12-13 Cynthia 選甲：個人補班）
    const makeUp = !!saturdayFullTime && (input.dayOffs || []).some((x) => x.pt_id === saturdayFullTime.id && x.date === saturday);
    if (makeUp) {
      warnings.push({ type: "day_off", date: saturday, ptId: saturdayFullTime.id, message: `正職 ${saturdayFullTime.name} 這週六補班，週一到週五照常上班，不補休` });
    } else if (saturdayFullTime && irreplaceable(saturdayFullTime)) {
      warnings.push({ type: "day_off", date: saturday, ptId: saturdayFullTime.id, message: `正職 ${saturdayFullTime.name} 輪到週六，主要崗位沒有別的正職能代，這週先不補休` });
    } else if (saturdayFullTime) {
      // 週六上班的正職另外休一個平日：挑時數上限加總最少的平日（一樣少挑比較晚的），出貨優先日不休
      const weekdays = openDates.filter((d) => d !== saturday && !isPriorityShippingDay(d, input.specialDates).isPriority && !onLeave(saturdayFullTime, d));
      const total = (d) => positions.reduce((sum, p) => sum + (cap.get(k2(d, p.id)) || 0), 0);
      // 試排頁手動指定的補休日優先，指定了就只休那天（2026-12-09 Cynthia：12/14 那週王瀞玉改休 12/15，登記休假會變成休兩天）
      const manual = (input.dayOffs || []).find((x) => x.pt_id === saturdayFullTime.id && x.date !== saturday && openDates.includes(x.date) && !onLeave(saturdayFullTime, x.date))?.date;
      // 另一位會出貨的正職那天也休假的話，出貨會沒有正職帶，先不選那天（2026-12-13 Cynthia：12/31 王瀞玉補休、黃盈珊休假）
      const leadLeft = (d) => fullTimers.some((x) => x.id !== saturdayFullTime.id && shippingPos && level(x.id, shippingPos.id) >= 3 && !onLeave(x, d) && !mains(x).every((id) => fullTimeOnly.has(id)));
      // 這週平日有放假（連假）就不補休，除非試排頁手動指定（2026-12-24 Cynthia：12/28 那週 1/1 放假，王瀞玉 1/2 上班不用補休）
      const holiday = weekDates.slice(0, 5).find((d) => isHolidayDate(d, input.specialDates));
      if (!manual && holiday) {
        warnings.push({ type: "day_off", date: saturday, ptId: saturdayFullTime.id, message: `正職 ${saturdayFullTime.name} 輪到週六，這週 ${dayLabel(holiday)} 放假，不補休` });
      }
      const off = !manual && holiday ? null : manual ?? [...weekdays].sort((a, b) => Number(leadLeft(b)) - Number(leadLeft(a)) || total(a) - total(b) || (a < b ? 1 : -1))[0];
      if (off) {
        fullTimeDayOff.set(saturdayFullTime.id, off);
        warnings.push({ type: "day_off", date: off, ptId: saturdayFullTime.id, message: `正職 ${saturdayFullTime.name} 輪到週六，${manual ? "照指定" : "系統"}安排 ${dayLabel(off)} 補休` });
      }
    }
  }

  // 新人（有設每週學習幾天）：只排學習和任務
  const learners = staff.filter((s) => !isFullTime(s) && s.learning_days_per_week > 0);
  const driver = driverPos ? staff.find((s) => mains(s).includes(driverPos.id) && !isFullTime(s)) : null;
  const driverFirst = !!driver && mains(driver).some((id) => id !== driverPos.id && level(driver.id, id) === 3);
  const fullTimeWorks = (s, date) => {
    if (onLeave(s, date) || fullTimeDayOff.get(s.id) === date) return false;
    if (date === saturday) return s.id === saturdayFullTime?.id;
    return true;
  };

  // ── 1b. 臨時指定：指定某人某天某段時間做某個崗位，先放進去、之後的調整都不動，其他人照規則排在旁邊；本週任務也排在旁邊（2026-12-26 Cynthia：李信賢 10:00 先做批發、11:30 接箱出貨）
  // （2026-12-04 Cynthia：12/8 小玉休假，讓預備轉正的人控出貨）。登記沒空的時間照樣排、提醒一下
  const pins = new Set(); // `${date}|${ptId}|${block}`
  const pinnedPositions = new Map(); // k2(date, ptId) -> Set(posId)
  for (const o of input.overrides || []) {
    const s = staffById.get(o.pt_id);
    const p = posById.get(o.position_id);
    if (!s || !p || !openDates.includes(o.date)) continue;
    const registered = new Set(registeredBlocks(s, o.date));
    const blocks = ALL_BLOCKS.filter((b) => b >= toMin(o.start_time) && b + BLOCK <= toMin(o.end_time) && !cell(o.date, s.id).has(b));
    for (const b of blocks) {
      assign(s, o.date, b, p.id);
      pins.add(`${o.date}|${s.id}|${b}`);
    }
    const k = k2(o.date, s.id);
    pinnedPositions.set(k, new Set([...(pinnedPositions.get(k) || []), p.id]));
    const off = blocks.filter((b) => !registered.has(b));
    if (off.length) warnings.push({ type: "override", date: o.date, ptId: s.id, message: `${dayLabel(o.date)} ${s.name} 臨時指定做${p.name}，其中 ${off.length / 2} 小時是他登記沒空的時間，照樣排` });
  }
  const isPinned = (date, ptId, b) => pins.has(`${date}|${ptId}|${b}`);
  const pinnedDay = (date, ptId) => pinnedPositions.has(k2(date, ptId));

  // ── 1. 本週任務：指定的人照登記的時段先放進任務崗位（新版還是用舊時段登記，對到新版時間）
  const taskPosByOldName = new Map(positions.filter((p) => p.included_in_auto_schedule === false).map((p) => [p.name, p]));
  // 一筆任務總共做崗位設的時數（處理批發訂單一筆 3 小時），登記幾個人就平分；崗位那天沒設時數就做滿整個時段。
  // 新人不算人數，用學習的方式跟做任務的老手一起做（5f）。從登記的時段開始做；同一人同一天做兩筆，後一筆接在前一筆後面，
  // 例如兩筆共 6 小時就是 9:00-12:30、13:30-16:00（2026-11-30 Cynthia）
  const isLearner = (id) => learners.some((x) => x.id === id);
  const taskTotal = (req, pos, times) =>
    cap.get(k2(req.date, pos.id)) || ALL_BLOCKS.filter((b) => b >= toMin(times[0]) && b + BLOCK <= toMin(times[1]) && win(pos.id, req.date).has(b)).length;
  const taskPlan = (s, req, pos, times, n) => {
    const mine = cell(req.date, s.id);
    const taskEnds = [...mine].filter(([, id]) => posById.get(id)?.included_in_auto_schedule === false).map(([b]) => b + BLOCK);
    const start = taskEnds.length ? Math.max(...taskEnds) : toMin(times[0]);
    const avail = new Set(availableBlocks(s, req.date));
    return ALL_BLOCKS.filter((b) => b >= start && win(pos.id, req.date).has(b) && avail.has(b) && !mine.has(b)).slice(0, n);
  };
  const slotStart = (req) => (OLD_SLOT_TIMES[req.slot] ? toMin(OLD_SLOT_TIMES[req.slot][0]) : 9999);
  for (const req of [...(input.taskRequests || [])].sort((a, b) => a.date.localeCompare(b.date) || slotStart(a) - slotStart(b))) {
    const pos = taskPosByOldName.get(req.position_name);
    const times = OLD_SLOT_TIMES[req.slot];
    if (!pos || !times || !openDates.includes(req.date)) {
      warnings.push({ type: "task", date: req.date, message: `${dayLabel(req.date)} ${req.slot}「${req.position_name}」新版還不會排，請手動安排` });
      continue;
    }
    const people = (req.pt_ids || []).filter((id) => staffById.has(id) && !isLearner(id));
    const total = taskTotal(req, pos, times);
    let left = 0;
    people.forEach((id, i) => {
      const s = staffById.get(id);
      const share = Math.floor(total / people.length) + (i < total % people.length ? 1 : 0);
      const plan = taskPlan(s, req, pos, times, share);
      for (const b of plan) assign(s, req.date, b, pos.id);
      left += share - plan.length;
    });
    // 有人那段時間沒空做不完，由其他登記的人接著做完（2026-12-26 Cynthia：12/30 李信賢只上午、11:30 接箱出貨，批發要湊滿 6 小時）
    for (const id of people) {
      if (left <= 0) break;
      const s = staffById.get(id);
      const plan = taskPlan(s, req, pos, times, left);
      for (const b of plan) assign(s, req.date, b, pos.id);
      left -= plan.length;
    }
    // 一人主導、一人輔助，主導的要三級（2026-12-18 Cynthia 選 A）；系統補人時已經先挑三級，登記的人都不是三級才提醒
    if (people.length && !people.some((id) => level(id, pos.id) === 3)) {
      warnings.push({ type: "task", date: req.date, message: `${dayLabel(req.date)} ${req.slot}「${pos.name}」登記的人都不是三級，沒有人主導，請確認` });
    }
  }

  // ── 1c. 正職學新崗位（2026-12-23 Cynthia：許庭瑄 3 月離職，王瀞玉一月學內勤）：設定期間每個平日排半天學習，只排選的那半天
  // （8:30 印訂單照常自己印；出貨優先日不學），跟臨時指定一樣先放、之後不動；學習時數另外加在崗位上限上面，原本做的人照做。
  // 那半天出貨沒有別的帶班的人（或無包裝沒人接）就那天不學、提醒
  for (const s of staff.filter((x) => isFullTime(x) && x.learn_position_id && posById.has(x.learn_position_id))) {
    const p = posById.get(s.learn_position_id);
    for (const date of openDates) {
      if (date === saturday || (s.learn_from && date < s.learn_from) || (s.learn_to && date > s.learn_to)) continue;
      // 出貨優先日不學、整天照常排（2026-12-23 Cynthia 選 B）
      if (!fullTimeWorks(s, date) || pinnedDay(date, s.id) || isPriorityShippingDay(date, input.specialDates).isPriority) continue;
      const shipWin = shippingPos ? win(shippingPos.id, date) || new Set() : new Set();
      // 學習時段出貨要有別的帶班的人：那幾格別的帶班的人都沒空、或被臨時指定去做別的，就留在出貨不學（2026-12-23 Cynthia：
      // 內勤上午事情多、上午學；黃盈珊休假、李睿懷 10:30-11:30、13:30-14:00 被指定箱出貨的日子，王瀞玉上午帶出貨、下午 14:00 起學）
      const works = (x) => (isFullTime(x) ? fullTimeWorks(x, date) : x.auto_schedule_weekdays !== false);
      // 無包裝每一格都要有人：學習的人以外，要有別的會做的人（不算出貨帶班的人）有空、沒被指定做別的，不然留下來做
      // （2026-12-24 Cynthia：12/31 會做無包裝的只剩王瀞玉、李睿懷，王瀞玉去學、李睿懷帶出貨，無包裝整天沒人）
      const tailWin = tailPos && cap.get(k2(date, tailPos.id)) > 0 ? win(tailPos.id, date) || new Set() : new Set();
      const tailOk = (b) =>
        !tailWin.has(b) ||
        staff.some(
          (x) =>
            x.id !== s.id &&
            !(leadSet && isLead(x)) &&
            !officeOnly(x) &&
            level(x.id, tailPos.id) >= 2 &&
            works(x) &&
            availableBlocks(x, date).includes(b) &&
            (!cell(date, x.id).has(b) || cell(date, x.id).get(b) === tailPos.id),
        );
      const leadOk = (b) =>
        !leadSet ||
        !shipWin.has(b) ||
        staff.some(
          (x) =>
            x.id !== s.id &&
            isLead(x) &&
            works(x) &&
            availableBlocks(x, date).includes(b) &&
            (!cell(date, x.id).has(b) || cell(date, x.id).get(b) === shippingPos.id),
        );
      const covered = (b) => tailOk(b) && leadOk(b);
      const printWin = printer && level(s.id, printer.id) >= 2 ? win(printer.id, date) || new Set() : new Set();
      // 那半天能學的格子：連續、都有別人帶出貨的最長一段
      const blocksOf = (m) => {
        const all = [...(win(p.id, date) || [])].filter((b) => isMorning(b) === m && !printWin.has(b) && availableBlocks(s, date).includes(b) && !cell(date, s.id).has(b)).sort((a, b) => a - b);
        let best = [];
        let run = [];
        for (const b of all) {
          run = covered(b) && (!run.length || b - run[run.length - 1] === BLOCK) ? [...run, b] : covered(b) ? [b] : [];
          if (run.length > best.length) best = run;
        }
        return { all, best };
      };
      // 只在選的那半天學，那半天有人帶的最長一段不到 2 小時就那天不學、整天照常排（2026-12-24 Cynthia：內勤上午事情多，
      // 不能排上午就不要排學習；原本會改下午學）
      const halfName = s.learn_half === "下午" ? "下午" : "上午";
      const pick = blocksOf(halfName === "上午");
      if (pick.best.length < 4) {
        warnings.push({ type: "override", date, ptId: s.id, message: `${dayLabel(date)} ${s.name} ${halfName}出貨沒有別的帶班的人（或無包裝沒人接），這天不排學${p.name}，整天照常排` });
        continue;
      }
      if (pick.best.length < pick.all.length) {
        const r = pick.best;
        warnings.push({ type: "override", date, ptId: s.id, message: `${dayLabel(date)} ${s.name} ${halfName}有一段出貨沒有別的帶班的人，學${p.name}只排 ${fmt(r[0])}-${fmt(r[r.length - 1] + BLOCK)}` });
      }
      const blocks = pick.best;
      for (const b of blocks) {
        assign(s, date, b, p.id);
        pins.add(`${date}|${s.id}|${b}`);
      }
      const key = k2(date, p.id);
      remaining.set(key, (remaining.get(key) || 0) + blocks.length);
      cap.set(key, (cap.get(key) || 0) + blocks.length);
      const k = k2(date, s.id);
      pinnedPositions.set(k, new Set([...(pinnedPositions.get(k) || []), p.id]));
    }
  }

  // 任務沒指定人、或指定的人數不夠時，可以補的 PT：會做（二級要有三級的人一起）、那段時間都有空、
  // 加上任務一天不超過 6 小時、一週不超過 5 天；車趟的人那天車趟有時數就不挑（2026-11-29 Cynthia：只挑 PT）
  const taskOpenings = (input.taskRequests || []).flatMap((req, index) => {
    const pos = taskPosByOldName.get(req.position_name);
    const times = OLD_SLOT_TIMES[req.slot];
    if (!pos || !times || !openDates.includes(req.date)) return [];
    const total = taskTotal(req, pos, times);
    const people = (req.pt_ids || []).filter((id) => staffById.has(id) && !isLearner(id));
    const missing = (req.headcount || 1) - people.length;
    if (missing <= 0 || total === 0) return [];
    const share = Math.ceil(total / (req.headcount || 1));
    const hasLevel3 = people.some((id) => level(id, pos.id) === 3);
    const candidates = staff
      .filter((x) => !isFullTime(x) && !isLearner(x.id) && !people.includes(x.id) && level(x.id, pos.id) >= (hasLevel3 ? 2 : 3))
      .filter((x) => x.id !== driver?.id || !(cap.get(k2(req.date, driverPos.id)) > 0))
      .filter((x) => (getWeekdayIndex(req.date) === 5 ? x.can_work_saturday : x.auto_schedule_weekdays !== false))
      .filter((x) => {
        const mine = cell(req.date, x.id);
        const days = openDates.filter((d) => d !== req.date && grid.get(k2(d, x.id))?.size).length;
        return taskPlan(x, req, pos, times, share).length === share && mine.size + share <= dayMaxBlocks(x) && days < PT_MAX_DAYS;
      })
      .map((x) => x.id);
    return [{ index, date: req.date, label: `${dayLabel(req.date)} ${req.slot}「${pos.name}」`, missing, filled: people.length, candidates }];
  });

  // 本週任務放完，PT 一天超過 6 小時的提醒（任務登記是照舊時段登記的，上午、下午都登記就會超過）
  for (const d of openDates) {
    for (const s of staff.filter((x) => !isFullTime(x))) {
      const n = grid.get(k2(d, s.id))?.size || 0;
      if (n > PT_MAX_BLOCKS) {
        warnings.push({ type: "task", date: d, ptId: s.id, message: `${dayLabel(d)} ${s.name} 本週任務排了 ${n / 2} 小時，超過 PT 一天最多 6 小時，請到任務登記調整` });
      }
    }
  }

  // 週六先排，之後週一到週五。每天排完如果有崗位排不滿，把那些崗位調成最優先整天重排一次，
  // 排得比較滿才用（例如優先的人先被排去出貨，無包裝出貨剩 2.5 小時湊不成 3 小時的班）
  const dayOrder = [...openDates].sort((a, b) => (a === saturday ? -1 : b === saturday ? 1 : a < b ? -1 : 1));
  const snapshotDay = (date) => ({
    grid: [...grid].filter(([k]) => k.startsWith(`${date}|`)).map(([k, m]) => [k, new Map(m)]),
    remaining: positions.map((p) => [k2(date, p.id), remaining.get(k2(date, p.id))]),
    weekBlocks: new Map(weekBlocks),
    occ: new Map(occ.get(date) || []),
    occ3: new Map(occ3.get(date) || []),
    half: [...fullTimeHalf].filter(([k]) => k.startsWith(`${date}|`)),
  });
  const restoreDay = (date, snap) => {
    for (const k of [...grid.keys()]) if (k.startsWith(`${date}|`)) grid.delete(k);
    for (const [k, m] of snap.grid) grid.set(k, new Map(m));
    cellCache.delete(date);
    for (const [k, v] of snap.remaining) remaining.set(k, v);
    for (const [k, v] of snap.weekBlocks) weekBlocks.set(k, v);
    occ.set(date, new Map(snap.occ));
    occ3.set(date, new Map(snap.occ3));
    for (const k of [...fullTimeHalf.keys()]) if (k.startsWith(`${date}|`)) fullTimeHalf.delete(k);
    for (const [k, v] of snap.half) fullTimeHalf.set(k, v);
  };
  const shortOf = (date) =>
    positions.filter((p) => p.included_in_auto_schedule !== false && (remaining.get(k2(date, p.id)) || 0) > 0);
  // 「上午、下午都要有人」的崗位某一邊沒人，比缺幾小時嚴重：一邊沒人算 100 格
  const uncoveredHalves = (date) =>
    positions
      .filter((p) => p.included_in_auto_schedule !== false && needsBothHalves(p, date))
      .reduce((n, p) => n + [true, false].filter((m) => halfUsed(p, date, m) === 0).length, 0);
  const shortBlocks = (date) => shortOf(date).reduce((sum, p) => sum + remaining.get(k2(date, p.id)), 0) + 100 * uncoveredHalves(date);
  // 一倉時數有調整空間（上限 4 小時，做到 3 小時就可以），最後調整時為了補出貨、無包裝可以少排，不算缺（2026-12-13 Cynthia）
  const FLEX_MIN_HOURS = new Map([["一倉進退貨處理", 3]]);
  const flexBlocks = (date, p) => (FLEX_MIN_HOURS.has(p.name) ? Math.max(0, (cap.get(k2(date, p.id)) || 0) - FLEX_MIN_HOURS.get(p.name) * 2) : 0);
  const countedLeft = (date, p) => Math.max(0, (remaining.get(k2(date, p.id)) || 0) - flexBlocks(date, p));
  const finalShort = (date) => shortBlocks(date) - positions.reduce((n, p) => n + Math.min(remaining.get(k2(date, p.id)) || 0, flexBlocks(date, p)), 0);
  // 一次只調一個崗位分別試（兩個都調等於沒分輕重），再試全部一起調，選缺最少的
  for (const date of dayOrder) {
    const start = snapshotDay(date);
    const run = (boost, spare = false) => {
      restoreDay(date, start);
      boosted = boost;
      spareFragments = spare;
      const dayWarnings = [];
      runDay(date, dayWarnings);
      return { snap: snapshotDay(date), dayWarnings, short: shortBlocks(date), boost };
    };
    let best = run(new Set());
    const short = shortOf(date).map((p) => p.id);
    for (const boost of [...short.map((id) => new Set([id])), ...(short.length > 1 ? [new Set(short)] : [])]) {
      if (best.short === 0) break;
      const attempt = run(boost);
      if (attempt.short < best.short) best = attempt;
    }
    if (best.short > 0) {
      const attempt = run(best.boost, true);
      if (attempt.short < best.short) best = attempt;
    }
    boosted = new Set();
    spareFragments = false;
    restoreDay(date, best.snap);
    warnings.push(...best.dayWarnings);
  }

  function runDay(date, warnings) {
    const fullTimers = staff.filter((s) => isFullTime(s) && fullTimeWorks(s, date));

    // ── 2. 印訂單：內勤先，不行再找會印的正職
    if (printer) {
      const printers = [...fullTimers].sort((a, b) => Number(!officeOnly(b)) - Number(!officeOnly(a)) || a.name.localeCompare(b.name, "zh-Hant"));
      for (const b of win(printer.id, date)) {
        const who = printers.find((s) => availableBlocks(s, date).includes(b) && !cell(date, s.id).has(b) && canDo(s, printer.id, date, b));
        if (who) assign(who, date, b, printer.id);
      }
    }

    // ── 3. 正職：主要崗位的時間全部排他，其他時間補還沒滿的崗位
    let overlap = 0; // 跟另一位正職一起做的格數
    const placeFullTimers = (split) => {
      // 分著帶的崗位先放，兩人剩下的時間不先排主要崗位，讓上午空著的人從早上一格一格先挑：黃盈珊上午帶出貨那天，
      // 一倉就是王瀞玉上午做，不會被黃盈珊下午拿走（不管兩人主要崗位怎麼設）
      let order = fullTimers;
      if (split) {
        // 上午帶的人 8:30 先印訂單，下午帶的人一早就能做別的（不然多一個半小時的崗位）
        for (const b of printer ? win(printer.id, date) : []) {
          if (cell(date, split.afternoon.id).get(b) !== printer.id || cell(date, split.morning.id).has(b)) continue;
          if (!availableBlocks(split.morning, date).includes(b) || level(split.morning.id, printer.id) < 2) continue;
          cell(date, split.afternoon.id).delete(b);
          occAdd(split.afternoon, date, b, printer.id, -1);
          weekBlocks.set(split.afternoon.id, weekBlocks.get(split.afternoon.id) - 1);
          remaining.set(k2(date, printer.id), remaining.get(k2(date, printer.id)) + 1);
          assign(split.morning, date, b, printer.id);
        }
        for (const s of [split.morning, split.afternoon]) {
          for (const b of availableBlocks(s, date)) if (!cell(date, s.id).has(b) && canDo(s, split.p.id, date, b)) assign(s, date, b, split.p.id);
        }
        order = [split.afternoon, split.morning, ...fullTimers.filter((s) => s !== split.morning && s !== split.afternoon)];
      }
      for (const s of fullTimers) {
        if (split && (s === split.morning || s === split.afternoon)) continue;
        const avail = availableBlocks(s, date);
        for (const posId of mains(s)) {
          for (const b of avail) if (!cell(date, s.id).has(b) && canDo(s, posId, date, b)) assign(s, date, b, posId);
        }
      }
      const idleOf = new Map();
      overlap = 0;
      for (const s of order) {
        const idle = [];
        for (const b of availableBlocks(s, date)) {
          if (cell(date, s.id).has(b)) continue;
          const pick = () =>
            positionOptions(s, date, b, mains(s)).find((id) => {
              const left = remaining.get(k2(date, id)) - 1;
              return !spareFragments || left === 0 || left >= PT_MIN_BLOCKS;
            });
          let posId = pick();
          if (!posId) {
            fullTimeOverlapOk = true;
            posId = pick();
            fullTimeOverlapOk = false;
            if (posId) overlap++;
          }
          if (posId) assign(s, date, b, posId);
          else idle.push(b);
        }
        idleOf.set(s.id, idle);
      }
      return idleOf;
    };
    // 兩位正職都會做的崗位（出貨），一人上午、一人下午分著帶：誰上午誰下午都試，挑正職沒事做的時間最少的
    const splits = [null];
    for (const p of positions.filter((q) => q.included_in_auto_schedule !== false && q.id !== printer?.id)) {
      const w = [...win(p.id, date)];
      if (!w.some(isMorning) || w.every(isMorning)) continue;
      const able = fullTimers.filter((s) => level(s.id, p.id) >= 2 && !(officeOnly(s) && p.id !== officePos.id));
      for (const a of able) for (const b of able) if (a !== b) splits.push({ p, morning: a, afternoon: b });
    }
    const setSplit = (split) => {
      for (const k of [...fullTimeHalf.keys()]) if (k.startsWith(`${date}|`)) fullTimeHalf.delete(k);
      if (!split) return;
      fullTimeHalf.set(`${date}|${split.morning.id}|${split.p.id}`, true);
      fullTimeHalf.set(`${date}|${split.afternoon.id}|${split.p.id}`, false);
    };
    const beforeFullTime = splits.length > 1 ? snapshotDay(date) : null;
    // 一樣少時照輪替挑：同一種排法連續做滿 ROTATE_DAYS 天（只算兩人都分著帶的日子）就換另一人上午帶，三個崗位都輪得到
    // （2026-12-05 Cynthia：每兩天換一次）
    const doesHalf = (d, s, posId, morning) => [...(grid.get(k2(d, s.id)) || [])].some(([b, id]) => id === posId && isMorning(b) === morning);
    const rotationRank = (split) => {
      if (!split) return 0;
      const did = (d, m, a) => doesHalf(d, m, split.p.id, true) && doesHalf(d, a, split.p.id, false);
      const seq = openDates
        .filter((d) => d < date)
        .map((d) => (did(d, split.morning, split.afternoon) ? "same" : did(d, split.afternoon, split.morning) ? "other" : null))
        .filter(Boolean);
      if (!seq.length) return 0;
      const last = seq[seq.length - 1];
      let run = 0;
      while (run < seq.length && seq[seq.length - 1 - run] === last) run++;
      return (last === "same") === (run < ROTATE_DAYS) ? 0 : 1;
    };
    let bestSplit = null;
    for (const split of splits) {
      if (beforeFullTime) restoreDay(date, beforeFullTime);
      setSplit(split);
      const idle = [...placeFullTimers(split).values()].reduce((n, l) => n + l.length, 0) + overlap;
      const used = rotationRank(split);
      if (!bestSplit || idle < bestSplit.idle || (idle === bestSplit.idle && split && bestSplit.split && used < bestSplit.used)) bestSplit = { split, idle, used };
    }
    if (beforeFullTime) restoreDay(date, beforeFullTime);
    setSplit(bestSplit.split);
    const idleOf = placeFullTimers(bestSplit.split);
    for (const s of fullTimers) {
      const idle = idleOf.get(s.id);
      if (!idle.length) continue;
      const sp = bestSplit.split;
      const why = sp && (sp.morning === s || sp.afternoon === s) ? `；${sp.p.name}${sp.morning === s ? "下午" : "上午"}換 ${(sp.morning === s ? sp.afternoon : sp.morning).name} 帶` : "";
      warnings.push({ type: "surplus", date, ptId: s.id, message: `${dayLabel(date)} 正職 ${s.name} 有 ${idle.length / 2} 小時沒有工作（${idle.map(fmt).join("、")} 起${why}）` });
    }

    // ── 4、5. PT 照排班順序，車趟的人（平日）最後
    const pts = staff
      .filter((s) => !isFullTime(s) && !onLeave(s, date) && !learners.includes(s))
      .filter((s) => (date === saturday ? s.can_work_saturday : s.auto_schedule_weekdays !== false))
      .filter((s) => cell(date, s.id).size > 0 || workDays(s, date) < PT_MAX_DAYS)
      .sort((a, b) => {
        if (date !== saturday && (a.id === driver?.id || b.id === driver?.id)) return (a.id === driver?.id) === driverFirst ? -1 : 1;
        if (date === saturday) return saturdayRank(a) - saturdayRank(b);
        return (
          (ORDER_RANK[a.schedule_order] ?? 1) - (ORDER_RANK[b.schedule_order] ?? 1) ||
          // 有設每天最少時數的人同順位裡先排（2026-12-23：李睿懷週五時數最多、排到最後，出貨已經被排滿）
          Number(!!b.daily_min_hours) - Number(!!a.daily_min_hours) ||
          coversOpenHalves(b, date) - coversOpenHalves(a, date) ||
          weekBlocks.get(a.id) - weekBlocks.get(b.id) ||
          a.name.localeCompare(b.name, "zh-Hant")
        );
      });
    // 二級的人要有三級的人在才能排，輪到他時三級的人可能還沒排；排不進去的人等大家排完再試一次（2026-11-28 沈素菁）
    const placeShift = (s, lastTry) => {
      const isDriver = s.id === driver?.id && date !== saturday;
      const weeklyLeft = isDriver ? Infinity : weeklyMaxBlocks(s) - weekBlocks.get(s.id);
      const shift = bestShift(s, date, Math.min(dayMaxBlocks(s), weeklyLeft), isDriver);
      if (!shift) {
        if (isDriver && lastTry) warnings.push({ type: "shortage", date, ptId: s.id, message: `${dayLabel(date)} 車趟的 ${s.name} 排不進去（車趟時間他沒空、車趟沒有設時數，或本週任務加車趟超過 6 小時）` });
        return false;
      }
      if (isDriver && shift.length < PT_MIN_BLOCKS) {
        warnings.push({ type: "surplus", date, ptId: s.id, message: `${dayLabel(date)} 車趟的 ${s.name} 只有 ${shift.length / 2} 小時工作（其他他會做的崗位都排滿了）` });
      }
      for (const [b, posId] of shift) if (!cell(date, s.id).has(b)) assign(s, date, b, posId);
      return true;
    };
    // 有任務的人不重排（重排會把任務拿掉）
    const hasTask = (x) => pinnedDay(date, x.id) || [...cell(date, x.id).values()].some((id) => posById.get(id)?.included_in_auto_schedule === false);
    const skipped = pts.filter((s) => !placeShift(s, false));
    for (const s of skipped) placeShift(s, true);

    // ── 6. 零頭時數：已經上班的 PT 延長班來補（新排一個人最少 3 小時，零頭只能這樣補）。
    // 先延長一次再做下面的修補（零頭能用延長補就不用動正職），修補完再延長一次
    function extendPts() {
      for (const s of pts) {
        const isDriver = s.id === driver?.id && date !== saturday;
        const avail = availableBlocks(s, date);
        const mine = cell(date, s.id);
        if (mine.size === 0) continue;
        const weeklyLeft = () => (isDriver ? Infinity : weeklyMaxBlocks(s) - weekBlocks.get(s.id));
        let extended = true;
        while (extended && mine.size < dayMaxBlocks(s) && weeklyLeft() > 0) {
          extended = false;
          const worked = avail.filter((b) => mine.has(b));
          const before = avail[avail.indexOf(worked[0]) - 1];
          const after = avail[avail.indexOf(worked[worked.length - 1]) + 1];
          for (const b of [after, before]) {
            if (b === undefined || !lunchOk([...mine.keys(), b])) continue;
            // 延長後還是半天班的話，只能延長原本的崗位
            const halfDay = [...mine.keys(), b].every((x) => isMorning(x) === isMorning(b));
            const only = !isDriver && halfDay ? new Set(mine.values()) : null;
            const posId = positionOptions(s, date, b, mains(s)).find((id) => !only || (only.size === 1 && only.has(id))) ?? null;
            if (!posId) continue;
            assign(s, date, b, posId);
            extended = true;
            break;
          }
          // 半天班往午休另一邊延長時，一格一格加會違反「午休前後各至少 2 小時」，要一次加 2 小時
          // （例如李玄鳳只排下午 4 小時，早上 10:30-12:30 的出貨還缺人，2026-11-28）
          const side = worked.every((b) => isMorning(b) === isMorning(worked[0])) ? isMorning(worked[0]) : null;
          // 原本的班沒貼著午休時（例如 14:30 才上班），午休到原本的班中間也要補上，不然中間空一段（2026-12-03 Cynthia：12/8 陳語姍 13:30-14:30 空著）
          if (extended || side === null) continue;
          const lunchGap = ALL_BLOCKS.filter((b) => isMorning(b) === side && (side ? b > worked[worked.length - 1] : b < worked[0]));
          const need = lunchGap.length + LUNCH_SIDE_MIN_BLOCKS;
          if (mine.size + need > dayMaxBlocks(s) || weeklyLeft() < need || lunchGap.some((b) => !avail.includes(b))) continue;
          const other = avail.filter((b) => isMorning(b) !== side);
          const jump = side ? other.slice(0, LUNCH_SIDE_MIN_BLOCKS) : other.slice(-LUNCH_SIDE_MIN_BLOCKS);
          if (jump.length < LUNCH_SIDE_MIN_BLOCKS || jump.some((b, i) => i > 0 && b - jump[i - 1] !== 30)) continue;
          const added = [];
          for (const b of side ? [...lunchGap, ...jump] : [...lunchGap, ...jump].reverse()) {
            const posId = pickPosition(s, date, b, mains(s));
            if (!posId) break;
            assign(s, date, b, posId);
            added.push(b);
          }
          if (added.length === need) extended = true;
          else for (const b of added) unassign(s, date, b);
        }
      }
    }
    extendPts();

    // ── 5b. 崗位剩不到 3 小時、PT 排不進去，是因為正職補空檔做掉一點：讓正職讓出來改做別的，找還沒上班的 PT 排一個完整的班，
    // 缺的有變少才用（例如正職多半小時去做無包裝，剩 2.5 小時沒人能排，2026-11-28）
    for (const p of positions) {
      const left = remaining.get(k2(date, p.id)) || 0;
      // 正職讓出來的時間不能比補到的還多（不要為了補半小時讓正職空 2.5 小時）
      if (p.included_in_auto_schedule === false || left === 0 || left >= PT_MIN_BLOCKS || PT_MIN_BLOCKS - left > left) continue;
      // 正職只讓出湊滿 3 小時需要的格數（從一天最後面讓），不要讓正職整個下午沒事做
      const freed = fullTimers
        .flatMap((s) => (mains(s).includes(p.id) ? [] : [...cell(date, s.id)].filter(([b, id]) => id === p.id && !isPinned(date, s.id, b)).map(([b]) => [s, b])))
        .sort((a, b) => b[1] - a[1])
        .slice(0, PT_MIN_BLOCKS - left);
      if (left + freed.length < PT_MIN_BLOCKS) continue;
      const before = shortBlocks(date);
      const snap = snapshotDay(date);
      for (const [s, b] of freed) unassign(s, date, b);
      let placed = false;
      for (const s of pts.filter((x) => x.id !== driver?.id && cell(date, x.id).size === 0)) {
        const weeklyLeft = weeklyMaxBlocks(s) - weekBlocks.get(s.id);
        const shift = bestShift(s, date, Math.min(dayMaxBlocks(s), weeklyLeft), false);
        if (!shift || !shift.some(([, id]) => id === p.id)) continue;
        for (const [b, posId] of shift) assign(s, date, b, posId);
        placed = true;
        break;
      }
      // 正職讓出來的時間要換別的工作做，不能空著（2026-12-05 Cynthia 選 B：正職要排滿，寧可少排一位 PT）
      const refilled =
        placed &&
        freed.every(([s, b]) => {
          let posId = positionOptions(s, date, b, mains(s))[0];
          if (!posId) {
            fullTimeOverlapOk = true;
            posId = positionOptions(s, date, b, mains(s))[0];
            fullTimeOverlapOk = false;
          }
          if (posId) assign(s, date, b, posId);
          return !!posId;
        });
      if (!refilled || shortBlocks(date) >= before) restoreDay(date, snap);
    }

    // ── 5c. 崗位還差一點、PT 湊不成班時，請會做的正職把一天最後幾格換過來做，之後 PT 延長班補正職讓出來的崗位
    // （例如無包裝出貨要兩個人重疊，正職 16:00 後換去做無包裝，2026-11-28）
    for (const p of positions) {
      let left = remaining.get(k2(date, p.id)) || 0;
      if (p.included_in_auto_schedule === false || left === 0) continue;
      for (const s of fullTimers) {
        if (left === 0) break;
        const mine = [...cell(date, s.id)].sort((a, b) => b[0] - a[0]);
        for (const [b, posId] of mine) {
          if (left === 0 || posId === p.id || mains(s).includes(posId) || !win(p.id, date).has(b) || isPinned(date, s.id, b)) break;
          unassign(s, date, b);
          if (canDo(s, p.id, date, b) && keepsSequence(s, date, b, p.id)) {
            assign(s, date, b, p.id);
            left--;
          } else {
            assign(s, date, b, posId);
            break;
          }
        }
      }
    }

    // ── 5d. 還是差一點：從已經上班的 PT 讓出一些時數，讓還沒上班、會做這個崗位的 PT 排一個 3 小時的班
    // （例如無包裝出貨要兩個人重疊，出貨已經被別人排滿，陳語姍湊不成 3 小時，2026-11-28 Cynthia：PT 把無包裝排滿）
    for (const p of positions) {
      const left = remaining.get(k2(date, p.id)) || 0;
      if (p.included_in_auto_schedule === false || left === 0 || left >= PT_MIN_BLOCKS) continue;
      const before = shortBlocks(date);
      // 還沒上班、或只上半天的人（例如陳語姍只排到下午 3 小時無包裝，早上的出貨已經被別人排滿）
      const halfDay = (x) => {
        const bs = [...cell(date, x.id).keys()];
        return bs.length === 0 || bs.every((b) => isMorning(b) === isMorning(bs[0]));
      };
      const idle = pts.filter((x) => x.id !== driver?.id && halfDay(x) && !hasTask(x) && [...win(p.id, date)].some((b) => cell(date, x.id).get(b) === p.id || canDo(x, p.id, date, b)));
      const donors = pts
        .filter((y) => y.id !== driver?.id && cell(date, y.id).size > 0 && !halfDay(y) && !hasTask(y))
        .sort((a, b) => (ORDER_RANK[b.schedule_order] ?? 1) - (ORDER_RANK[a.schedule_order] ?? 1) || weekBlocks.get(b.id) - weekBlocks.get(a.id));
      let done = false;
      for (const x of idle) {
        for (const y of donors) {
          const snap = snapshotDay(date);
          const saved = boosted;
          boosted = new Set([p.id]);
          const wasWorking = cell(date, x.id).size > 0;
          // 有設每天最少時數的人讓完還要排得到那麼多（2026-12-23：李睿懷 7 小時被讓成 5 小時）
          const yMin = Math.min(cell(date, y.id).size, dayMinBlocks(y));
          for (const b of [...cell(date, y.id).keys()]) unassign(y, date, b);
          for (const b of [...cell(date, x.id).keys()]) unassign(x, date, b);
          const xLeft = weeklyMaxBlocks(x) - weekBlocks.get(x.id);
          // 原本沒上班的人只排 3 小時（少拿別人的時數）；原本只上半天的人改排整天
          const xShift = bestShift(x, date, Math.min(wasWorking ? dayMaxBlocks(x) : PT_MIN_BLOCKS, xLeft), false);
          if (xShift?.some(([, id]) => id === p.id)) {
            for (const [b, posId] of xShift) assign(x, date, b, posId);
            const yLeft = weeklyMaxBlocks(y) - weekBlocks.get(y.id);
            const yShift = bestShift(y, date, Math.min(dayMaxBlocks(y), yLeft), false);
            if (yShift) for (const [b, posId] of yShift) assign(y, date, b, posId);
            done = !!yShift && cell(date, y.id).size >= yMin && shortBlocks(date) < before;
          }
          boosted = saved;
          if (done) break;
          restoreDay(date, snap);
        }
        if (done) break;
      }
    }

    extendPts();

    // ── 5e. 還是差一點、又沒有空的人：請已經上班、會做的 PT 把班的最後幾格換過來做，讓出來的崗位再由別的 PT 延長補；
    // 缺的有變少才用（例如無包裝要兩個人重疊，黃依婷最後 1.5 小時改做無包裝，李玄鳳延長補出貨，2026-11-28）
    for (const p of positions) {
      if (p.included_in_auto_schedule === false || (remaining.get(k2(date, p.id)) || 0) === 0) continue;
      for (const y of pts) {
        let left = remaining.get(k2(date, p.id)) || 0;
        const mine = [...cell(date, y.id)].sort((a, b) => b[0] - a[0]);
        if (left === 0 || y.id === driver?.id || pinnedDay(date, y.id) || mine.length === 0 || mine.every(([b]) => isMorning(b) === isMorning(mine[0][0]))) continue;
        const before = shortBlocks(date);
        const snap = snapshotDay(date);
        for (const [b, posId] of mine) {
          if (left === 0 || posId === p.id || posById.get(posId)?.included_in_auto_schedule === false || !win(p.id, date).has(b)) break;
          unassign(y, date, b);
          if (!canDo(y, p.id, date, b) || !keepsSequence(y, date, b, p.id)) {
            assign(y, date, b, posId);
            break;
          }
          assign(y, date, b, p.id);
          left--;
        }
        extendPts();
        if (shortBlocks(date) >= before) restoreDay(date, snap);
      }
    }

    // ── 5f. 學習：新人這週還沒學滿、今天又沒上班時，跟當天做他要學的崗位（他二級的崗位）的三級老手同一段時間，做「每次學習幾小時」。
    // 學習時數是 Cynthia 自己填的，另外加在崗位上限上面，不佔崗位時數（箱出貨一天 3 小時老手就做滿，2026-11-29 Cynthia）
    for (const x of learners.filter((t) => !onLeave(t, date) && cell(date, t.id).size === 0 && workDays(t, date) < maxDays(t))) {
      const need = Math.round((x.learning_hours || 1) * 2);
      const xAvail = new Set(availableBlocks(x, date));
      // 任務也可以學（例如處理批發訂單老手做 3 小時，新人跟著做 1 小時，2026-11-30 Cynthia），任務先。
      // 那天有好幾個他要學的崗位都有老手在做、他也有空時，每個崗位都學「每次學習幾小時」（一天最多兩個崗位、不跳回，
      // 2026-12-03 Cynthia：12/7 批發訂單、箱出貨各學 1 小時）
      const taskFirst = (q) => Number(q.included_in_auto_schedule === false);
      for (const p of positions.filter((q) => level(x.id, q.id) === 2).sort((a, b) => taskFirst(b) - taskFirst(a))) {
        let placed = false;
        for (const m of staff.filter((y) => level(y.id, p.id) === 3)) {
          const mine = [...cell(date, m.id)].filter(([, id]) => id === p.id).map(([b]) => b).sort((a, b) => a - b);
          for (let i = 0; i + need <= mine.length && !placed; i++) {
            const bs = mine.slice(i, i + need);
            const together = bs.every((b, j) => j === 0 || b - bs[j - 1] === BLOCK || (bs[j - 1] + BLOCK === LUNCH_START && b === AFTERNOON_BLOCKS[0]));
            if (!together || bs.some((b) => cell(date, x.id).has(b)) || !lunchOk([...cell(date, x.id).keys(), ...bs])) continue;
            const after = new Map(cell(date, x.id));
            for (const b of bs) after.set(b, p.id);
            const order = [...after].sort((a, b) => a[0] - b[0]).map(([, id]) => id);
            const runs = order.filter((id, j) => j === 0 || order[j - 1] !== id);
            if (new Set(runs).size !== runs.length || runs.length > MAX_POSITIONS_PER_DAY) continue;
            if (!bs.every((b) => xAvail.has(b) && canDo(x, p.id, date, b, { ignoreRemaining: true }))) continue;
            for (const b of bs) {
              assign(x, date, b, p.id);
              remaining.set(k2(date, p.id), remaining.get(k2(date, p.id)) + 1);
            }
            placed = true;
          }
          if (placed) break;
        }
      }
    }

    // ── 5g. 崗位一天不到 3 小時、整天沒人做（12/11 李睿懷休假，箱出貨 2.5 小時）：還沒上班、會做（三級）的 PT 排一段剛好做完的短班，
    // 新人也可以；不受一天至少 3 小時、午休前後各 2 小時的限制。越早開始越好（2026-12-02 Cynthia：李信賢 10:30 開始做 2.5 小時）。
    // 會做的三級的人那天都登記沒空（休假、那段時間沒空）時，二級的新人可以一個人做（李信賢箱出貨還在學，但李睿懷休假那天由他頂；
    // 三級的人有來、只是被排去做別的不算，2026-12-02 Cynthia）
    // 臨時指定去做別的崗位的人也不算有空（2026-12-04 Cynthia：李睿懷控出貨那天，箱出貨由李信賢頂）
    const registeredFree = (y, posId) => {
      const pinned = pinnedPositions.get(k2(date, y.id));
      if (pinned && !pinned.has(posId)) return false;
      return registeredBlocks(y, date).some((b) => win(posId, date).has(b));
    };
    for (const p of positions) {
      const key = k2(date, p.id);
      const total = cap.get(key) || 0;
      if (p.included_in_auto_schedule === false || total === 0 || remaining.get(key) !== total) continue;
      const W = [...win(p.id, date)].sort((a, b) => a - b);
      // 崗位時間本身湊不成一般的班時，上限 3 小時以上也一樣排短班（2026-12-23：箱出貨上午 2 小時、下午 1.5 小時，跨午休要各 2 小時；
      // 出貨優先日箱出貨 4 小時、李睿懷整天帶出貨，由李信賢做）
      const am = W.filter((b) => isMorning(b)).length;
      const pm = W.length - am;
      const regularFits = am >= PT_MIN_BLOCKS || pm >= PT_MIN_BLOCKS || (am >= LUNCH_SIDE_MIN_BLOCKS && pm >= LUNCH_SIDE_MIN_BLOCKS && W.length >= PT_MIN_BLOCKS);
      if (total >= PT_MIN_BLOCKS && regularFits) continue;
      const need = Math.min(total, W.length);
      const both = needsBothHalves(p, date);
      const people = staff
        .filter((x) => !isFullTime(x) && x.id !== driver?.id && (level(x.id, p.id) === 3 || (learners.includes(x) && level(x.id, p.id) === 2 && !staff.some((y) => level(y.id, p.id) === 3 && registeredFree(y, p.id)))))
        .filter((x) => !onLeave(x, date) && cell(date, x.id).size === 0 && workDays(x, date) < PT_MAX_DAYS)
        .filter((x) => (date === saturday ? x.can_work_saturday : x.auto_schedule_weekdays !== false))
        .sort((a, b) => level(b.id, p.id) - level(a.id, p.id) || (ORDER_RANK[a.schedule_order] ?? 1) - (ORDER_RANK[b.schedule_order] ?? 1) || weekBlocks.get(a.id) - weekBlocks.get(b.id) || a.name.localeCompare(b.name, "zh-Hant"));
      let placed = false;
      for (const x of people) {
        const avail = new Set(availableBlocks(x, date));
        for (let i = 0; i + need <= W.length && !placed; i++) {
          const run = W.slice(i, i + need);
          const together = run.every((b, j) => j === 0 || b - run[j - 1] === BLOCK || (run[j - 1] + BLOCK === LUNCH_START && b === AFTERNOON_BLOCKS[0]));
          if (!together || (both && run.every((b) => isMorning(b) === isMorning(run[0]))) || !run.every((b) => avail.has(b))) continue;
          const snap = snapshotDay(date);
          placed = run.every((b) => canDo(x, p.id, date, b, { alone: true }) && (assign(x, date, b, p.id), true));
          if (!placed) restoreDay(date, snap);
        }
        if (placed) break;
      }
    }
    extendPts();

    fixFragments(date);
    regrow(date);
    smoothHandoffs(date);
  }

  // 有設「同時至少幾人」的崗位還有人數不夠的時段：一個 PT 的班整段拿掉，換他自己或那天還沒上班的 PT 重找一段班
  // （這時找班會優先補到人不夠的時段），原本的人有剩的時數再找一次。缺的時數、二級沒三級陪、不到 1 小時的零頭、
  // 排班順序都沒變差，人數不夠的格數有變少才用。整週排好才做一次（每次試排都做太慢）
  function pairUp(date) {
    const regular = (s) => !isFullTime(s) && s.id !== driver?.id && !learners.includes(s);
    const canWorkToday = (s) =>
      !onLeave(s, date) && workDays(s, date) < PT_MAX_DAYS && (date === saturday ? s.can_work_saturday : s.auto_schedule_weekdays !== false);
    // 同一個排班順序裡時數差多少（不要為了搭配讓同順序的人時數更不平均）
    const spread = () => {
      const rs = staff.filter(regular);
      return rs.reduce((n, a) => n + rs.filter((b) => rankOf(b) === rankOf(a)).reduce((m, b) => m + Math.abs(weekBlocks.get(a.id) - weekBlocks.get(b.id)), 0), 0);
    };
    // 要搭配的崗位為了讓上午、下午都有人，最多可以少排半小時，不算缺（2026-12-04：12/9 出貨時數都排滿了，
    // 黃盈珊換到上午出貨後，下午多出的半小時沒人能做）
    const leftAtStart = new Map(pairPositions.map((p) => [p.id, remaining.get(k2(date, p.id)) || 0]));
    const unusedNow = () => pairPositions.map((p) => (remaining.get(k2(date, p.id)) || 0) - leftAtStart.get(p.id));
    const state = () => ({
      short: finalShort(date) - unusedNow().reduce((n, u) => n + Math.max(0, Math.min(1, u)), 0),
      over: unusedNow().some((u) => u > 1),
      orphans: orphans(date), frags: fragments(date).length, deficit: pairDeficit(date), order: orderGapNow(), spread: spread() });
    const notWorse = (a, b) => !a.over && a.short <= b.short && a.orphans <= b.orphans && a.frags <= b.frags && a.order <= b.order && a.spread <= b.spread;
    pairAware = true;
    for (let round = 0; round < 5; round++) {
      const before = state();
      if (before.deficit === 0) break;
      let best = null;
      for (const x of staff.filter(regular)) {
        const mine = [...cell(date, x.id)];
        if (mine.length === 0 || pinnedDay(date, x.id) || mine.some(([, id]) => posById.get(id)?.included_in_auto_schedule === false)) continue;
        // 換人只換排班順序一樣或更前面的人（不要把優先的人的班讓給最後才排的人）
        for (const z of [x, ...staff.filter((y) => regular(y) && rankOf(y) <= rankOf(x) && cell(date, y.id).size === 0 && canWorkToday(y))]) {
          const snap = snapshotDay(date);
          for (const [b] of mine) unassign(x, date, b);
          const shift = bestShift(z, date, z === x ? mine.length : dayMaxBlocks(z), false);
          if (shift) for (const [b, posId] of shift) assign(z, date, b, posId);
          if (shift && z !== x) {
            const rest = bestShift(x, date, dayMaxBlocks(x), false);
            if (rest) for (const [b, posId] of rest) assign(x, date, b, posId);
          }
          const after = state();
          if (shift && notWorse(after, before) && after.deficit < (best?.after.deficit ?? before.deficit)) best = { after, snap: snapshotDay(date) };
          restoreDay(date, snap);
        }
      }
      // 正職上午、下午做的事對調：要搭配的崗位改做人不夠的那半天，另一個工作換到另一半天，再讓一個 PT 重找班補多出來的時數。
      // 換過去後沒事做的時間空著（2026-12-04 Cynthia：12/10 黃盈珊上午出貨、下午一倉，出貨 9:00 才開始，8:30-9:00 空著）。
      // 這是為了讓上午、下午都有人搭配，同順序 PT 時數差一點不擋
      const movable = (s) => cell(date, s.id).size > 0 && !pinnedDay(date, s.id) && !taskOn(s, date);
      const repairers = staff.filter((x) => regular(x) && (movable(x) || (cell(date, x.id).size === 0 && canWorkToday(x))));
      for (const f of staff.filter((s) => isFullTime(s) && movable(s))) {
        for (const p of pairPositions) {
          for (const half of [true, false]) {
            const snap = snapshotDay(date);
            const old = new Map(cell(date, f.id));
            const mine = [...old].filter(([, id]) => id !== printer?.id).map(([b]) => b);
            for (const b of mine) unassign(f, date, b);
            for (const b of mine.filter((b) => isMorning(b) === half).sort((a, b) => a - b)) {
              if (canDo(f, p.id, date, b) && keepsSequence(f, date, b, p.id)) assign(f, date, b, p.id);
            }
            // 這半天輪另一位正職帶時換不過去，只會把原本的工作打散、多出空檔，不算對調
            const halfCount = (m) => [...m].filter(([b, id]) => id === p.id && isMorning(b) === half).length;
            if (halfCount(cell(date, f.id)) <= halfCount(old)) {
              restoreDay(date, snap);
              continue;
            }
            // 另一半天先排，這半天剩下的時間最後補（先補的話會佔掉另一個工作，下午就不能再做）
            const rest = mine.filter((b) => !cell(date, f.id).has(b)).sort((a, b) => Number(isMorning(a) === half) - Number(isMorning(b) === half) || a - b);
            for (const b of rest) {
              let posId = positionOptions(f, date, b, mains(f))[0];
              if (!posId) {
                fullTimeOverlapOk = true;
                posId = positionOptions(f, date, b, mains(f))[0];
                fullTimeOverlapOk = false;
              }
              if (posId) assign(f, date, b, posId);
            }
            const same = old.size === cell(date, f.id).size && [...old].every(([b, id]) => cell(date, f.id).get(b) === id);
            if (!same) {
              const flipped = snapshotDay(date);
              for (const x of [null, ...repairers]) {
                restoreDay(date, flipped);
                if (x) {
                  for (const b of [...cell(date, x.id).keys()]) unassign(x, date, b);
                  const shift = bestShift(x, date, Math.min(dayMaxBlocks(x), weeklyMaxBlocks(x) - weekBlocks.get(x.id)), false);
                  if (!shift) continue;
                  for (const [b, posId] of shift) assign(x, date, b, posId);
                }
                const after = state();
                const ok = !after.over && after.short <= before.short && after.orphans <= before.orphans && after.frags <= before.frags && after.order <= before.order;
                if (ok && after.deficit < (best?.after.deficit ?? before.deficit)) best = { after, snap: snapshotDay(date), flip: { f, p, half } };
              }
            }
            restoreDay(date, snap);
          }
        }
      }
      if (!best) break;
      restoreDay(date, best.snap);
      if (best.flip) flips.push({ date, ...best.flip });
    }
    pairAware = false;
    pairPositions.forEach((p, i) => {
      if (unusedNow()[i] > 0 && leftAtStart.get(p.id) === 0) pairUnused.add(k2(date, p.id));
    });
  }
  const flips = [];
  const pairUnused = new Set();

  // 零頭拿掉後那個人的班變短了，崗位還缺人時，接著他原本的崗位把班延長回來，不會再多出零頭
  // （2026-12-10 Cynthia：12/14 出貨還缺 7 小時，葉翠茹 8:30 半小時一倉被拿掉後只剩 5.5 小時）
  function regrow(date) {
    for (const s of staff) {
      if (isFullTime(s) || s.id === driver?.id || learners.includes(s)) continue;
      const mine = cell(date, s.id);
      const avail = availableBlocks(s, date);
      let grew = mine.size > 0;
      while (grew && mine.size < dayMaxBlocks(s)) {
        grew = false;
        const bs = [...mine.keys()].sort((a, b) => a - b);
        const ends = [
          [ALL_BLOCKS[ALL_BLOCKS.indexOf(bs[bs.length - 1]) + 1], bs[bs.length - 1]],
          [ALL_BLOCKS[ALL_BLOCKS.indexOf(bs[0]) - 1], bs[0]],
        ];
        for (const [b, next] of ends) {
          const posId = mine.get(next);
          if (b === undefined || !avail.includes(b) || isPinned(date, s.id, next) || posById.get(posId)?.included_in_auto_schedule === false) continue;
          if (!lunchOk([...bs, b]) || !canDo(s, posId, date, b) || !keepsSequence(s, date, b, posId)) continue;
          assign(s, date, b, posId);
          grew = true;
          break;
        }
      }
    }
  }

  // 無包裝出貨盡量集中給一個人做（2026-12-10 Cynthia）：兩個人分著做時，把一個人的無包裝整段換給另一個人，
  // 另一個人那段時間原本做的事換回來給他，兩人時數都不變。每個崗位都不能缺更多，做到 17:30、搭配、零頭、二級沒三級陪、
  // 換人接手中間空一段都不能變差
  function concentrateTail(date) {
    if (!tailPos || !(cap.get(k2(date, tailPos.id)) > 0)) return;
    const W = [...win(tailPos.id, date)];
    const doers = () => staff.filter((x) => W.some((b) => cell(date, x.id).get(b) === tailPos.id));
    const seqOk = (x) => {
      const [first] = cell(date, x.id);
      return !first || keepsSequence(x, date, first[0], first[1]);
    };
    const state = () => ({ people: doers().length, holes: tailHoles(date), gap: tailGap(date), short: positions.map((p) => countedLeft(date, p)), pair: pairDeficit(date), frags: fragments(date).length, orphans: orphans(date), handoffs: positions.reduce((n, p) => n + handoffGaps(date, p.id), 0) });
    for (let round = 0; round < 5; round++) {
      const before = state();
      if (before.people <= 1) return;
      let done = false;
      for (const a of doers()) {
        const mine = W.filter((b) => cell(date, a.id).get(b) === tailPos.id);
        if (mine.some((b) => isPinned(date, a.id, b))) continue;
        for (const c of doers().filter((x) => x !== a)) {
          const theirs = mine.map((b) => cell(date, c.id).get(b));
          if (theirs.some((q, i) => !q || q === tailPos.id || q === printer?.id || posById.get(q)?.included_in_auto_schedule === false || isPinned(date, c.id, mine[i]))) continue;
          const snap = snapshotDay(date);
          for (const b of mine) unassign(a, date, b);
          for (const b of mine) unassign(c, date, b);
          let ok = true;
          mine.forEach((b, i) => {
            if ((ok = ok && canDo(a, theirs[i], date, b, { ignoreRemaining: true }))) assign(a, date, b, theirs[i]);
          });
          for (const b of mine) if ((ok = ok && canDo(c, tailPos.id, date, b, { ignoreRemaining: true }))) assign(c, date, b, tailPos.id);
          const after = ok && seqOk(a) && seqOk(c) ? state() : null;
          if (
            after &&
            after.people < before.people &&
            after.holes <= before.holes &&
            after.gap <= before.gap &&
            after.short.every((n, j) => n <= before.short[j]) &&
            after.pair <= before.pair &&
            after.frags <= before.frags &&
            after.orphans <= before.orphans &&
            after.handoffs <= before.handoffs
          ) {
            done = true;
            break;
          }
          restoreDay(date, snap);
        }
        if (done) break;
      }
      if (!done) return;
    }
  }

  // 出貨有時段沒有正職或 B組帶時：① 帶班的人和沒人帶那段在做出貨的人，那段時間的工作對調（兩人時數不變）
  // ② 一位 B組 PT 和另一位 PT 一起重找班，B組的人優先補沒人帶的時段。PT 總時數不能變多，各項都不能變差
  function leadFill(date) {
    // 週六大多手動排，只提醒不調整（2026-12-13 Cynthia）
    if (!shippingPos || saturdayDates.has(date) || !(cap.get(k2(date, shippingPos.id)) > 0)) return;
    const seqOk = (x) => {
      const [first] = cell(date, x.id);
      return !first || keepsSequence(x, date, first[0], first[1]);
    };
    const ptBlocks = () => staff.filter((x) => !isFullTime(x)).reduce((n, x) => n + weekBlocks.get(x.id), 0);
    const state = () => ({ over: overCap(date), gaps: leadGapBlocks(date).length, pt: ptBlocks(), holes: tailHoles(date), short: positions.map((p) => countedLeft(date, p)), pair: pairDeficit(date), frags: fragments(date).length, orphans: orphans(date), order: orderGapNow(), handoffs: positions.reduce((n, p) => n + handoffGaps(date, p.id), 0) });
    const okVs = (after, before, best) =>
      after.gaps < (best?.gaps ?? before.gaps) &&
      after.over <= before.over &&
      after.pt <= before.pt &&
      after.holes <= before.holes &&
      after.short.reduce((n, x) => n + x, 0) <= before.short.reduce((n, x) => n + x, 0) &&
      after.pair <= before.pair &&
      after.frags <= before.frags &&
      after.orphans <= before.orphans &&
      after.handoffs <= before.handoffs &&
      after.order <= before.order;
    for (let round = 0; round < 10; round++) {
      const before = state();
      if (before.gaps === 0) return;
      let best = null;
      const gapSet = new Set(leadGapBlocks(date));
      // ⓪ 帶班的人班挪一下：頭或尾的出貨讓出來，改做沒人帶、他有空的時段，出貨時數不變
      // （2026-12-24 Cynthia：12/31 李睿懷 9:00 來、17:00 做滿 7.5 小時下班，17:00-17:30 出貨沒人帶；改 9:30 來做到 17:30）
      for (const l of staff.filter(isLead)) {
        const free = [...gapSet].filter((b) => !cell(date, l.id).has(b) && availableBlocks(l, date).includes(b)).sort((x, y) => x - y);
        if (!free.length) continue;
        const own = [...cell(date, l.id)].filter(([b, id]) => id === shippingPos.id && !isPinned(date, l.id, b) && !gapSet.has(b)).map(([b]) => b).sort((x, y) => x - y);
        for (const take of [own.slice(0, free.length), own.slice(-free.length)]) {
          if (take.length !== free.length) continue;
          const snap = snapshotDay(date);
          for (const b of take) unassign(l, date, b);
          let ok = true;
          for (const b of free) if ((ok = ok && canDo(l, shippingPos.id, date, b, { ignoreRemaining: true }))) assign(l, date, b, shippingPos.id);
          const after = ok && seqOk(l) ? state() : null;
          // 有人帶比兩人搭配重要：挪過去後一開始那段只剩一個人可以（挪幾格就最多多幾格）
          if (after && okVs({ ...after, pair: Math.max(before.pair, after.pair - take.length) }, before, best?.after)) best = { after, snap: snapshotDay(date) };
          restoreDay(date, snap);
        }
      }
      // ① 對調：N 在沒人帶的時段做出貨，L（帶班的人）同時段做別的
      for (const n of staff.filter((x) => !isLead(x))) {
        const mine = [...cell(date, n.id)].filter(([b, id]) => id === shippingPos.id && gapSet.has(b) && !isPinned(date, n.id, b)).map(([b]) => b).sort((a, b) => a - b);
        if (!mine.length) continue;
        for (const l of staff.filter(isLead)) {
          const theirs = mine.filter((b) => {
            const q = cell(date, l.id).get(b);
            return q && q !== shippingPos.id && q !== printer?.id && posById.get(q)?.included_in_auto_schedule !== false && !isPinned(date, l.id, b);
          });
          for (let lo = 0; lo < theirs.length; lo++) {
            for (let hi = lo; hi < theirs.length; hi++) {
              const run = theirs.slice(lo, hi + 1);
              if (run.some((b, j) => j > 0 && b - run[j - 1] !== BLOCK && !(run[j - 1] + BLOCK === LUNCH_START && b === AFTERNOON_BLOCKS[0]))) continue;
              const qs = run.map((b) => cell(date, l.id).get(b));
              const snap = snapshotDay(date);
              let ok = true;
              run.forEach((b, j) => {
                unassign(n, date, b);
                unassign(l, date, b);
                if ((ok = ok && canDo(l, shippingPos.id, date, b, { ignoreRemaining: true }))) assign(l, date, b, shippingPos.id);
                if ((ok = ok && canDo(n, qs[j], date, b, { ignoreRemaining: true }))) assign(n, date, b, qs[j]);
              });
              const after = ok && seqOk(n) && seqOk(l) ? state() : null;
              if (after && okVs(after, before, best?.after)) best = { after, snap: snapshotDay(date) };
              restoreDay(date, snap);
            }
          }
        }
      }
      // ④ 帶班的人那半天整段改做出貨，那時候在做出貨、沒人帶的人接手他原本的工作（例如 12/17 黃盈珊上午一倉改出貨、葉翠茹改做一倉）
      const shipWin = new Set(win(shippingPos.id, date));
      for (const l of staff.filter(isLead)) {
        for (const m of [true, false]) {
          if (![...gapSet].some((b) => isMorning(b) === m)) continue;
          const mineL = [...cell(date, l.id)].filter(([b, q]) => isMorning(b) === m && shipWin.has(b) && q !== shippingPos.id && q !== printer?.id && posById.get(q)?.included_in_auto_schedule !== false && !isPinned(date, l.id, b));
          if (!mineL.length) continue;
          const snap = snapshotDay(date);
          const touched = new Set([l]);
          let ok = true;
          for (const [b, q] of mineL) {
            unassign(l, date, b);
            // 已經接手的人先接；接了會跳回原本崗位的不接，那段就少排（一倉可以少排）
            const cands = staff.filter((x) => !isLead(x) && gapSet.has(b) && cell(date, x.id).get(b) === shippingPos.id && !isPinned(date, x.id, b)).sort((x, y) => Number(touched.has(y)) - Number(touched.has(x)));
            for (const n of cands) {
              unassign(n, date, b);
              if (canDo(n, q, date, b, { ignoreRemaining: true })) {
                assign(n, date, b, q);
                if (seqOk(n)) {
                  touched.add(n);
                  break;
                }
                unassign(n, date, b);
              }
              assign(n, date, b, shippingPos.id);
            }
            if ((ok = ok && canDo(l, shippingPos.id, date, b, { ignoreRemaining: true }))) assign(l, date, b, shippingPos.id);
          }
          const after = ok && [...touched].every(seqOk) ? state() : null;
          if (after && okVs(after, before, best?.after)) best = { after, snap: snapshotDay(date) };
          restoreDay(date, snap);
        }
      }
      // ③ 整天的班對調：B組的人做沒人帶那位的班，那位做 B組的人的班（例如 12/26 李睿懷整天無包裝，換去出貨）
      const avail = (x) => new Set(availableBlocks(x, date));
      const plain = (x) => cell(date, x.id).size > 0 && !isFullTime(x) && x.id !== driver?.id && !learners.includes(x) && !pinnedDay(date, x.id) && !taskOn(x, date);
      for (const n of staff.filter((x) => !isLead(x) && plain(x) && [...cell(date, x.id)].some(([b, id]) => id === shippingPos.id && gapSet.has(b)))) {
        for (const l of staff.filter((x) => isLead(x) && plain(x))) {
          const pn = [...cell(date, n.id)];
          const pl = [...cell(date, l.id)];
          const an = avail(n);
          const al = avail(l);
          if (pn.some(([b]) => !al.has(b)) || pl.some(([b]) => !an.has(b))) continue;
          const snap = snapshotDay(date);
          for (const [b] of pn) unassign(n, date, b);
          for (const [b] of pl) unassign(l, date, b);
          let ok = true;
          for (const [b, id] of pn) if ((ok = ok && canDo(l, id, date, b, { ignoreRemaining: true }))) assign(l, date, b, id);
          for (const [b, id] of pl) if ((ok = ok && canDo(n, id, date, b, { ignoreRemaining: true }))) assign(n, date, b, id);
          const after = ok && seqOk(n) && seqOk(l) ? state() : null;
          if (after && okVs(after, before, best?.after)) best = { after, snap: snapshotDay(date) };
          restoreDay(date, snap);
        }
      }
      // ② B組 PT 和另一位 PT 一起重找班（B組的人先找、優先補沒人帶的時段）
      const movable = staff.filter((x) => !isFullTime(x) && x.id !== driver?.id && !learners.includes(x) && cell(date, x.id).size > 0 && !pinnedDay(date, x.id) && !taskOn(x, date));
      const canWorkToday = (x) => !onLeave(x, date) && workDays(x, date) < PT_MAX_DAYS && (date === saturday ? x.can_work_saturday : x.auto_schedule_weekdays !== false);
      const leads = staff.filter((x) => !isFullTime(x) && isLead(x) && x.id !== driver?.id && !learners.includes(x) && !pinnedDay(date, x.id) && !taskOn(x, date) && (cell(date, x.id).size > 0 || canWorkToday(x)));
      for (const x of leads) {
        for (const y of movable.filter((v) => v !== x)) {
          const snap = snapshotDay(date);
          // 兩人加起來的時數不變多：B組的人先找（最多兩人原本的總時數），剩下的給另一人，不到 3 小時就不排他
          const keep = cell(date, y.id).size + cell(date, x.id).size;
          for (const z of [x, y]) for (const b of [...cell(date, z.id).keys()]) unassign(z, date, b);
          leadAware = true;
          const first = bestShift(x, date, Math.min(dayMaxBlocks(x), keep), false);
          leadAware = false;
          let ok = !!first;
          if (first) for (const [b, posId] of first) assign(x, date, b, posId);
          const rest = keep - cell(date, x.id).size;
          if (ok && rest >= PT_MIN_BLOCKS) {
            const second = bestShift(y, date, Math.min(dayMaxBlocks(y), rest), false);
            if (second) for (const [b, posId] of second) assign(y, date, b, posId);
          }
          const after = ok ? state() : null;
          if (after && okVs(after, before, best?.after)) best = { after, snap: snapshotDay(date) };
          restoreDay(date, snap);
        }
      }
      if (!best) return;
      restoreDay(date, best.snap);
    }
  }

  // 主導任務的 PT 那天至少 3 小時（2026-12-18 Cynthia 選乙：批發兩人一起做、時數照舊平分，做完接著排別的工作）：
  // 其他崗位都排滿了，就跟另一位 PT 一起重找班，從他那裡拿時數過來。PT 總時數不加、缺的總時數不變多，其他各項不變差
  // 只看主導的人（那天做的任務他是三級）；輔助的人時間短沒關係（2026-12-18 Cynthia：李信賢只做箱出貨和批發輔助）
  const shortTaskers = (date) => staff.filter((x) => !isFullTime(x) && !learners.includes(x) && x.id !== driver?.id && cell(date, x.id).size < PT_MIN_BLOCKS && [...cell(date, x.id).values()].some((id) => posById.get(id)?.included_in_auto_schedule === false && level(x.id, id) === 3));
  function taskMinFill(date) {
    const ptBlocks = () => staff.filter((x) => !isFullTime(x)).reduce((n, x) => n + cell(date, x.id).size, 0);
    const state = () => ({ shortTask: shortTaskers(date).length, pt: ptBlocks(), short: positions.reduce((n, p) => n + countedLeft(date, p), 0), over: overCap(date), gaps: leadGapBlocks(date).length, holes: tailHoles(date), pair: pairDeficit(date), frags: fragments(date).length, orphans: orphans(date), handoffs: positions.reduce((n, p) => n + handoffGaps(date, p.id), 0) });
    const isTask = (id) => posById.get(id)?.included_in_auto_schedule === false;
    const room = (z) => Math.min(dayMaxBlocks(z), weeklyMaxBlocks(z) - weekBlocks.get(z.id) + cell(date, z.id).size);
    for (let round = 0; round < 10; round++) {
      const before = state();
      if (before.shortTask === 0) return;
      let best = null;
      for (const x of shortTaskers(date)) {
        if ([...cell(date, x.id).keys()].some((b) => isPinned(date, x.id, b))) continue;
        for (const y of staff.filter((v) => v !== x && !isFullTime(v) && !learners.includes(v) && v.id !== driver?.id && cell(date, v.id).size > 0 && !pinnedDay(date, v.id))) {
          // 他的班從 3 小時試到最長，留時間給 y；y 先找、他後找也試
          for (let len = PT_MIN_BLOCKS; len <= room(x); len++) {
           for (const yFirst of [false, true]) {
          const snap = snapshotDay(date);
          for (const [b, id] of [...cell(date, y.id)]) if (!isTask(id)) unassign(y, date, b);
          const place = (z, max) => {
            const sz = bestShift(z, date, max, false);
            if (sz) for (const [b, posId] of sz) if (!cell(date, z.id).has(b)) assign(z, date, b, posId);
            return sz;
          };
          if (yFirst) place(y, room(y));
          const sx = place(x, len);
          // 同一天另一位任務時數不夠的人也一起找（例如批發兩人都只有 1.5 小時）
          if (sx) for (const z of shortTaskers(date)) if (z !== y) place(z, room(z));
          if (sx && !yFirst) place(y, room(y));
          const a = sx ? state() : null;
          if (
            a &&
            cell(date, x.id).size >= PT_MIN_BLOCKS &&
            a.shortTask < before.shortTask &&
            a.pt <= before.pt &&
            a.short <= before.short &&
            a.over <= before.over &&
            a.gaps <= before.gaps &&
            a.holes <= before.holes &&
            a.pair <= before.pair &&
            a.frags <= before.frags &&
            a.orphans <= before.orphans &&
            a.handoffs <= before.handoffs &&
            (!best || a.shortTask < best.a.shortTask || (a.shortTask === best.a.shortTask && a.short + a.pt < best.a.short + best.a.pt))
          ) {
            best = { a, snap: snapshotDay(date) };
          }
          restoreDay(date, snap);
           }
          }
        }
      }
      if (!best) return;
      restoreDay(date, best.snap);
    }
  }

  // 正職盡量排滿（2026-12-18 Cynthia）：正職有空的時間 ① 接手 PT 班頭或班尾那段（PT 少排，還要 3 小時以上或整天不排）
  // ② 接不到就做他那天已經在做、還沒排滿上限的崗位。人數搭配、帶班、無包裝、零頭都不能變差
  function fullTimeFill(date) {
    const seqOk = (x) => {
      const [first] = cell(date, x.id);
      return !first || keepsSequence(x, date, first[0], first[1]);
    };
    const idleOf = (f) => availableBlocks(f, date).filter((b) => !cell(date, f.id).has(b));
    const workers = fullTimers.filter((f) => cell(date, f.id).size > 0 && !pinnedDay(date, f.id));
    const ptBlocks = () => staff.filter((x) => !isFullTime(x)).reduce((n, x) => n + cell(date, x.id).size, 0);
    const state = () => ({ over: overCap(date), idle: workers.reduce((n, f) => n + idleOf(f).length, 0), pt: ptBlocks(), gaps: leadGapBlocks(date).length, holes: tailHoles(date), pair: pairDeficit(date), frags: fragments(date).length, orphans: orphans(date), handoffs: positions.reduce((n, p) => n + handoffGaps(date, p.id), 0) });
    const notWorse = (a, b) => a.over <= b.over && a.gaps <= b.gaps && a.holes <= b.holes && a.pair <= b.pair && a.frags <= b.frags && a.orphans <= b.orphans && a.handoffs <= b.handoffs;
    const auto = (q) => q && q !== printer?.id && posById.get(q)?.included_in_auto_schedule !== false;
    for (let round = 0; round < 40; round++) {
      const before = state();
      if (before.idle === 0) return;
      let best = null;
      const consider = (after, snap) => {
        if (after && notWorse(after, before) && after.idle < before.idle && after.pt <= before.pt && (!best || after.pt < best.after.pt || (after.pt === best.after.pt && after.idle < best.after.idle))) best = { after, snap };
      };
      for (const f of workers) {
        const idle = new Set(idleOf(f));
        for (const x of staff.filter((v) => !isFullTime(v) && cell(date, v.id).size > 0)) {
          const xs = [...cell(date, x.id).keys()].sort((a, b) => a - b);
          // 從班頭或班尾往內拿連續一段，那段 f 都有空
          for (const side of [xs, [...xs].reverse()]) {
            for (let k = 1; k <= xs.length; k++) {
              const take = side.slice(0, k);
              if (!idle.has(take[k - 1]) || isPinned(date, x.id, take[k - 1]) || !auto(cell(date, x.id).get(take[k - 1]))) break;
              const left = xs.length - k;
              if (left > 0 && left < PT_MIN_BLOCKS) continue;
              const snap = snapshotDay(date);
              let ok = true;
              for (const b of take) {
                const q = cell(date, x.id).get(b);
                unassign(x, date, b);
                if ((ok = ok && canDo(f, q, date, b, { ignoreRemaining: true }))) assign(f, date, b, q);
              }
              const after = ok && seqOk(f) && seqOk(x) && lunchOk([...cell(date, x.id).keys()]) ? state() : null;
              consider(after, after && snapshotDay(date));
              restoreDay(date, snap);
            }
          }
        }
      }
      if (!best) {
        // 接不到 PT 的班：接著做前後同一個崗位（不能超過崗位上限）
        for (const f of workers) {
          for (const b of idleOf(f)) {
            const near = [b - BLOCK, b + BLOCK, b === AFTERNOON_BLOCKS[0] ? LUNCH_START - BLOCK : null, b === LUNCH_START - BLOCK ? AFTERNOON_BLOCKS[0] : null].map((n) => n !== null && cell(date, f.id).get(n)).filter(auto);
            for (const q of new Set(near)) {
              if (!canDo(f, q, date, b) || !keepsSequence(f, date, b, q)) continue;
              const snap = snapshotDay(date);
              assign(f, date, b, q);
              consider(state(), snapshotDay(date));
              restoreDay(date, snap);
            }
          }
        }
      }
      if (!best) return;
      restoreDay(date, best.snap);
    }
  }

  // 正職不能有空的時間、崗位上限也不能超過（2026-12-26 Cynthia 選 A）：前面都排完正職還有空，PT 讓出時間給正職，
  // 讓了以後無包裝少一點、少了兩人搭配也照做（12/30 葉翠茹不來，黃盈珊 14:30-17:30 一個人做無包裝）；其他崗位都不能變差
  function fullTimeNoIdle(date) {
    const seqOk = (x) => {
      const [first] = cell(date, x.id);
      return !first || keepsSequence(x, date, first[0], first[1]);
    };
    const idleOf = (f) => availableBlocks(f, date).filter((b) => !cell(date, f.id).has(b));
    const workers = fullTimers.filter((f) => cell(date, f.id).size > 0 && !pinnedDay(date, f.id));
    const isPt = (x) => !isFullTime(x) && x.id !== driver?.id && !learners.includes(x);
    const auto = (q) => q && q !== printer?.id && posById.get(q)?.included_in_auto_schedule !== false;
    const others = positions.filter((p) => p.id !== tailPos?.id);
    const pairOf = (p) =>
      100 * halfPairShort(date, p.id) +
      [...win(p.id, date)].reduce((m, b) => m + (isMorning(b) ? MORNING_SHORT_WEIGHT : 1) * Math.max(0, minStaff(p.id) - (occ.get(date)?.get(k2(b, p.id)) || 0)), 0);
    const state = () => ({
      over: overCap(date),
      short: others.map((p) => countedLeft(date, p)),
      pair: pairPositions.filter((p) => p.id !== tailPos?.id && (cap.get(k2(date, p.id)) || 0) > 0).reduce((n, p) => n + pairOf(p), 0),
      idle: workers.reduce((n, f) => n + idleOf(f).length, 0),
      pt: staff.filter((x) => !isFullTime(x)).reduce((n, x) => n + cell(date, x.id).size, 0),
      gaps: leadGapBlocks(date).length,
      holes: tailHoles(date),
      frags: fragments(date).length,
      orphans: orphans(date),
      handoffs: positions.reduce((n, p) => n + handoffGaps(date, p.id), 0),
    });
    for (let round = 0; round < 20; round++) {
      const before = state();
      if (before.idle === 0) return;
      const ok = (a, slack) =>
        a && a.over <= before.over && a.short.every((n, j) => n <= before.short[j]) && a.pair <= before.pair + slack && a.gaps <= before.gaps && a.holes <= before.holes &&
        a.frags <= before.frags && a.orphans <= before.orphans && a.handoffs <= before.handoffs && a.idle < before.idle && a.pt <= before.pt;
      let best = null;
      const consider = (a, slack = 0) => {
        if (ok(a, slack) && (!best || a.idle < best.a.idle || (a.idle === best.a.idle && (a.pt < best.a.pt || (a.pt === best.a.pt && a.pair < best.a.pair))))) best = { a, snap: snapshotDay(date) };
      };
      // ① 正職接著做前後同一個崗位，同崗位的 PT 晚一點來或早一點下班（不改午休時間，2026-12-26 Cynthia：12/30 李睿懷 17:00 下班，
      // 黃盈珊 14:00 接著出貨）；PT 少排的那格人數搭配可以少一人
      for (const f of workers) {
        for (const b of idleOf(f)) {
          const near = [b - BLOCK, b + BLOCK, b === AFTERNOON_BLOCKS[0] ? LUNCH_START - BLOCK : null, b === LUNCH_START - BLOCK ? AFTERNOON_BLOCKS[0] : null].map((n) => n !== null && cell(date, f.id).get(n)).filter(auto);
          for (const q of new Set(near)) {
            fullTimeOverlapOk = true;
            const can = canDo(f, q, date, b, { ignoreRemaining: true }) && keepsSequence(f, date, b, q);
            fullTimeOverlapOk = false;
            if (!can) continue;
            // 有設每天最少時數的人（李睿懷）最後才少排
            for (const x of staff.filter((v) => isPt(v) && [...cell(date, v.id).values()].includes(q)).sort((u, v) => Number(!!u.daily_min_hours) - Number(!!v.daily_min_hours))) {
              const mine = cell(date, x.id);
              if (mine.size - 1 > 0 && mine.size - 1 < Math.max(PT_MIN_BLOCKS, dayMinBlocks(x))) continue;
              const xs = [...mine.keys()];
              for (const e of [Math.min(...xs), Math.max(...xs)].filter((e) => mine.get(e) === q && !isPinned(date, x.id, e))) {
                const snap = snapshotDay(date);
                unassign(x, date, e);
                assign(f, date, b, q);
                if (seqOk(x) && lunchOk([...cell(date, x.id).keys()])) consider(state(), 1);
                restoreDay(date, snap);
              }
            }
          }
        }
      }
      // ② 一位 PT 那天不排，他做的崗位正職有空就接（葉翠茹的無包裝給黃盈珊）
      for (const y of staff.filter((v) => isPt(v) && cell(date, v.id).size > 0 && !pinnedDay(date, v.id) && !taskOn(v, date) && !v.daily_min_hours)) {
        const snap = snapshotDay(date);
        const ys = [...cell(date, y.id)];
        for (const [b] of ys) unassign(y, date, b);
        for (const [b, q] of ys) {
          fullTimeOverlapOk = true;
          const f = workers.find((g) => idleOf(g).includes(b) && canDo(g, q, date, b) && keepsSequence(g, date, b, q));
          fullTimeOverlapOk = false;
          if (f) assign(f, date, b, q);
        }
        if (workers.every(seqOk)) consider(state());
        restoreDay(date, snap);
      }
      if (!best) return;
      restoreDay(date, best.snap);
    }
  }

  // 正職上午、下午換崗位（2026-12-20 Cynthia：12/24 黃盈珊改上午出貨、下午一倉，王瀞玉下午改做無包裝）：
  // 正職半天改做另一個崗位（可以跟另一位正職同時做），PT 整天重找班。PT 時數變少（一樣多時正職沒事的時間或人數不夠的時段變少）、
  // 其他條件都沒變差才用
  const swappedDays = new Set();
  function fullTimeSwap(date) {
    if (date === saturday) return;
    const auto = (q) => q && q !== printer?.id && posById.get(q)?.included_in_auto_schedule !== false;
    const flex = fullTimers.filter((f) => cell(date, f.id).size > 0 && !pinnedDay(date, f.id) && !officeOnly(f));
    const idleOf = (f) => availableBlocks(f, date).filter((b) => !cell(date, f.id).has(b));
    const ptBlocks = () => staff.filter((x) => !isFullTime(x)).reduce((n, x) => n + cell(date, x.id).size, 0);
    // 有設每天最少時數的人不能因為換崗位被排不到（2026-12-26 Cynthia：12/30 李睿懷只剩臨時指定的 3 小時）
    const underMin = () => staff.filter((x) => !isFullTime(x) && x.daily_min_hours && cell(date, x.id).size > 0 && cell(date, x.id).size < dayMinBlocks(x)).length;
    const state = () => ({ under: underMin(), pt: ptBlocks(), idle: flex.reduce((n, f) => n + idleOf(f).length, 0), over: overCap(date), short: positions.reduce((n, p) => n + countedLeft(date, p), 0), gaps: leadGapBlocks(date).length, holes: tailHoles(date), pair: pairDeficit(date), frags: fragments(date).length, orphans: orphans(date), handoffs: positions.reduce((n, p) => n + handoffGaps(date, p.id), 0) });
    const before = state();
    if (before.idle === 0 && before.pair === 0) return;
    // 那半天改做一個他現在那半天沒在做、而且有 PT 在做、還沒排滿，或另一位會做別的崗位的正職在做的崗位
    // （連陳軒只會二倉，二倉不用試）
    const versatile = (g) => autoPositionIds.filter((q) => auto(q) && level(g.id, q) >= 2).length >= 2;
    const ptPositions = new Set(staff.filter((x) => !isFullTime(x) || (flex.includes(x) && versatile(x))).flatMap((x) => [...cell(date, x.id).values()]));
    const halfMoves = (f, morning) => {
      const now = new Set([...cell(date, f.id)].filter(([b]) => isMorning(b) === morning).map(([, id]) => id));
      fullTimeOverlapOk = true;
      const qs = autoPositionIds.filter((q) => auto(q) && !now.has(q) && (ptPositions.has(q) || (remaining.get(k2(date, q)) || 0) > 0) && [...win(q, date)].some((b) => isMorning(b) === morning && canDo(f, q, date, b, { ignoreRemaining: true })));
      fullTimeOverlapOk = false;
      return [null, ...qs];
    };
    const plans = flex.map((f) => halfMoves(f, true).flatMap((m) => halfMoves(f, false).map((a) => ({ f, m, a }))).filter((x) => x.m || x.a));
    if (!plans.some((ps) => ps.length)) return;
    // 每位正職各挑一種（或不換），組合起來
    let combos = [[]];
    for (const ps of plans) combos = combos.flatMap((c) => [c, ...ps.map((x) => [...c, x])]);
    combos = combos.filter((c) => c.length);
    const regular = (x) => !isFullTime(x) && x.id !== driver?.id && !learners.includes(x);
    const isTask = (id) => posById.get(id)?.included_in_auto_schedule === false;
    const clearPts = () => {
      for (const x of staff.filter(regular)) for (const [b, id] of [...cell(date, x.id)]) if (!isTask(id) && !isPinned(date, x.id, b)) unassign(x, date, b);
    };
    const applyFullTime = (combo) => {
      for (const { f, m, a } of combo) {
        for (const [q, morning] of [[m, true], [a, false]]) {
          if (!q) continue;
          for (const [b, id] of [...cell(date, f.id)]) if (isMorning(b) === morning && auto(id) && !isPinned(date, f.id, b)) unassign(f, date, b);
          fullTimeOverlapOk = true;
          for (const b of availableBlocks(f, date)) if (isMorning(b) === morning && !cell(date, f.id).has(b) && canDo(f, q, date, b) && keepsSequence(f, date, b, q)) assign(f, date, b, q);
          fullTimeOverlapOk = false;
        }
      }
      for (const f of flex) {
        for (const b of idleOf(f)) {
          let q = pickPosition(f, date, b, mains(f));
          if (!q) {
            fullTimeOverlapOk = true;
            q = pickPosition(f, date, b, mains(f));
            fullTimeOverlapOk = false;
          }
          if (q) assign(f, date, b, q);
        }
      }
    };
    const placePts = () => {
      const pts = staff
        .filter((s) => regular(s) && !onLeave(s, date) && s.auto_schedule_weekdays !== false && (cell(date, s.id).size > 0 || workDays(s, date) < PT_MAX_DAYS))
        .sort((a, b) => (ORDER_RANK[a.schedule_order] ?? 1) - (ORDER_RANK[b.schedule_order] ?? 1) || Number(!!b.daily_min_hours) - Number(!!a.daily_min_hours) || coversOpenHalves(b, date) - coversOpenHalves(a, date) || weekBlocks.get(a.id) - weekBlocks.get(b.id) || a.name.localeCompare(b.name, "zh-Hant"));
      const place = (s) => {
        const shift = bestShift(s, date, Math.min(dayMaxBlocks(s), weeklyMaxBlocks(s) - weekBlocks.get(s.id) + cell(date, s.id).size), false);
        if (shift) for (const [b, posId] of shift) if (!cell(date, s.id).has(b)) assign(s, date, b, posId);
        return !!shift;
      };
      pairAware = true;
      leadAware = true;
      for (const s of pts.filter((s) => !place(s))) place(s);
      pairAware = false;
      leadAware = false;
    };
    const start = snapshotDay(date);
    // 每種先快速排一次 PT，缺的少、PT 時數少、人數不夠的少的前 6 種再做完整調整
    const ranked = combos
      .map((combo) => {
        clearPts();
        applyFullTime(combo);
        placePts();
        fixFragments(date);
        const a = state();
        restoreDay(date, start);
        return { combo, a };
      })
      .filter(({ a }) => a.idle <= before.idle && a.pt <= before.pt)
      .sort((x, y) => x.a.over + x.a.short - (y.a.over + y.a.short) || x.a.pt - y.a.pt || x.a.pair - y.a.pair)
      .slice(0, 6);
    // 人數搭配會記下「正職上午/下午改做某崗位」的提醒，沒用的試法要拿掉
    const flipsOf = () => flips.filter((x) => x.date === date);
    const setFlips = (list) => {
      for (let i = flips.length - 1; i >= 0; i--) if (flips[i].date === date) flips.splice(i, 1);
      flips.push(...list);
    };
    const startFlips = flipsOf();
    let best = null;
    for (const { combo } of ranked) {
      setFlips([]);
      clearPts();
      applyFullTime(combo);
      placePts();
      fixFragments(date);
      if (pairPositions.length) pairUp(date);
      tailFill(date);
      concentrateTail(date);
      leadFill(date);
      fullTimeFill(date);
      const a = state();
      const ok =
        a.under <= before.under && a.over <= before.over && a.short <= before.short && a.gaps <= before.gaps && a.holes <= before.holes && a.pair <= before.pair &&
        a.frags <= before.frags && a.orphans <= before.orphans && a.handoffs <= before.handoffs && a.idle <= before.idle &&
        (a.pt < before.pt || (a.pt === before.pt && (a.idle < before.idle || a.pair < before.pair)));
      if (ok && (!best || a.pt < best.a.pt || (a.pt === best.a.pt && a.idle + a.pair < best.a.idle + best.a.pair))) best = { a, snap: snapshotDay(date), flips: flipsOf() };
      restoreDay(date, start);
    }
    setFlips(best ? best.flips : startFlips);
    if (!best) return;
    restoreDay(date, best.snap);
    swappedDays.add(date);
  }

  function tailFill(date) {
    if (!tailPos || date === saturday || !(cap.get(k2(date, tailPos.id)) > 0)) return;
    const W = [...win(tailPos.id, date)].sort((a, b) => a - b);
    const seqOk = (s) => {
      const [first] = cell(date, s.id);
      return !first || keepsSequence(s, date, first[0], first[1]);
    };
    // 每個崗位都不能比原本缺更多（不要無包裝少缺一點、換成一倉缺）
    const state = () => ({ holes: tailHoles(date), gap: tailGap(date), short: positions.map((p) => countedLeft(date, p)), pair: pairDeficit(date), frags: fragments(date).length, orphans: orphans(date), order: orderGapNow(), handoffs: positions.reduce((n, p) => n + handoffGaps(date, p.id), 0) });
    for (let round = 0; round < 10; round++) {
      const before = state();
      if (before.gap === 0 && before.holes === 0) return;
      // 先少沒人的格子，一樣多才看越晚越多
      const better = (a, b) => a.holes < b.holes || (a.holes === b.holes && a.gap < b.gap);
      // 補到沒人的格子時，可以從別的崗位調時間過來（缺的總時數不變多就好）；其他時候每個崗位都不能缺更多
      const sum = (xs) => xs.reduce((n, x) => n + x, 0);
      const shortOk = (after) => (after.holes < before.holes ? sum(after.short) <= sum(before.short) : after.short.every((n, j) => n <= before.short[j]));
      let best = null;
      for (const a of staff) {
        const mine = W.filter((b) => cell(date, a.id).get(b) === tailPos.id && !isPinned(date, a.id, b));
        for (const c of staff.filter((x) => x !== a)) {
          for (let k = 1; k <= mine.length; k++) {
            for (const from of [mine.slice(0, k), mine.slice(-k)]) {
              for (let i = 0; i + k <= W.length; i++) {
                const to = W.slice(i, i + k);
                const q = cell(date, c.id).get(to[0]);
                if (to[0] <= from[0] || !q || q === tailPos.id || q === printer?.id || posById.get(q)?.included_in_auto_schedule === false) continue;
                if (to.some((b) => cell(date, c.id).get(b) !== q || isPinned(date, c.id, b))) continue;
                const snap = snapshotDay(date);
                for (const b of from) unassign(a, date, b);
                for (const b of to) unassign(c, date, b);
                let ok = true;
                for (const b of from) if ((ok = ok && canDo(a, q, date, b))) assign(a, date, b, q);
                for (const b of to) if ((ok = ok && canDo(c, tailPos.id, date, b))) assign(c, date, b, tailPos.id);
                const after = ok && seqOk(a) && seqOk(c) ? state() : null;
                if (
                  after &&
                  better(after, best?.after ?? before) &&
                  shortOk(after) &&
                  after.pair <= before.pair &&
                  after.frags <= before.frags &&
                  after.orphans <= before.orphans &&
                  after.handoffs <= before.handoffs
                ) {
                  best = { after, snap: snapshotDay(date) };
                }
                restoreDay(date, snap);
              }
            }
          }
        }
      }
      // 沒人的格子：那時候在做別的崗位的人，把包含這格的一段換成做無包裝（例如 12/15 葉翠茹 14:30 出貨改做無包裝）
      const idlePts = () =>
        staff.filter(
          (z) =>
            !isFullTime(z) &&
            z.id !== driver?.id &&
            !learners.includes(z) &&
            z.auto_schedule_weekdays !== false &&
            cell(date, z.id).size === 0 &&
            !taskOn(z, date) &&
            availableBlocks(z, date).length > 0,
        );
      for (const h of W.filter((b) => !(occ.get(date)?.get(k2(b, tailPos.id)) > 0))) {
        for (const x of staff) {
          const q = cell(date, x.id).get(h);
          if (!q || q === tailPos.id || q === printer?.id || posById.get(q)?.included_in_auto_schedule === false) continue;
          const own = W.filter((b) => cell(date, x.id).get(b) === q && !isPinned(date, x.id, b));
          const i = own.indexOf(h);
          if (i < 0) continue;
          for (let lo = 0; lo <= i; lo++) {
            for (let hi = i; hi < own.length; hi++) {
              const run = own.slice(lo, hi + 1);
              if (run.some((b, j) => j > 0 && b - run[j - 1] !== BLOCK)) continue;
              const snap = snapshotDay(date);
              let ok = true;
              for (const b of run) {
                unassign(x, date, b);
                if ((ok = ok && canDo(x, tailPos.id, date, b))) assign(x, date, b, tailPos.id);
              }
              const accept = (after) =>
                after &&
                better(after, best?.after ?? before) &&
                shortOk(after) &&
                after.pair <= before.pair &&
                after.frags <= before.frags &&
                after.orphans <= before.orphans &&
                after.handoffs <= before.handoffs;
              const after = ok && seqOk(x) ? state() : null;
              if (accept(after)) best = { after, snap: snapshotDay(date) };
              // 換過去後原本的崗位少人，可以多排一位那天還沒排的 PT 補（無包裝一定要有人，2026-12-24 Cynthia：
              // 12/31 王瀞玉 14:30-16:00 出貨沒人接，無包裝只做 16:00 以後；李玄鳳那天有空沒排）
              if (ok && seqOk(x) && !accept(after)) {
                for (const z of idlePts()) {
                  const mid = snapshotDay(date);
                  const shift = bestShift(z, date, Math.min(dayMaxBlocks(z), weeklyMaxBlocks(z) - weekBlocks.get(z.id)), false);
                  if (shift) {
                    for (const [b, posId] of shift) assign(z, date, b, posId);
                    const after2 = state();
                    if (accept(after2)) best = { after: after2, snap: snapshotDay(date) };
                  }
                  restoreDay(date, mid);
                }
              }
              restoreDay(date, snap);
            }
          }
        }
      }
      // 兩個 PT 一起重找班，找班時無包裝越晚越好（例如陳語姍晚一小時來做到 17:30，她早上的一倉改由黃依婷先做）
      const movable = staff.filter((x) => !isFullTime(x) && x.id !== driver?.id && !learners.includes(x) && cell(date, x.id).size > 0 && !pinnedDay(date, x.id) && !taskOn(x, date));
      for (const x of movable) {
        for (const y of movable.filter((v) => v !== x)) {
          const snap = snapshotDay(date);
          for (const s of [x, y]) for (const b of [...cell(date, s.id).keys()]) unassign(s, date, b);
          tailAware = true;
          let ok = true;
          for (const s of [x, y]) {
            const shift = ok && bestShift(s, date, Math.min(dayMaxBlocks(s), weeklyMaxBlocks(s) - weekBlocks.get(s.id)), false);
            if (shift) for (const [b, posId] of shift) assign(s, date, b, posId);
            else ok = false;
          }
          tailAware = false;
          const after = ok ? state() : null;
          if (
            after &&
            better(after, best?.after ?? before) &&
            shortOk(after) &&
            after.pair <= before.pair &&
            after.frags <= before.frags &&
            after.orphans <= before.orphans &&
            after.handoffs <= before.handoffs &&
            after.order <= before.order
          ) {
            best = { after, snap: snapshotDay(date) };
          }
          restoreDay(date, snap);
        }
      }
      if (!best) return;
      restoreDay(date, best.snap);
    }
  }

  // 一人一天做同一個崗位最少 1 小時（2026-11-30 Cynthia：黃依婷最後半小時無包裝看不懂要幹嘛）。印訂單、上午下午都要有人的崗位
  // （箱出貨）、車趟、任務、新人學習、正職不算。只有半小時的人：先讓接著做這個崗位的人多做這半小時；不行就他多做半小時湊成
  // 1 小時，從做同一個崗位、做比較多的人那裡拿；都不行就不排這半小時，寧願空著列為缺
  // 上午下午都要有人只看那天真的分上午、下午的（無包裝出貨只有週六分，平日只有下午，2026-12-04 Cynthia：12/7 葉翠茹無包裝只排半小時）
  function exemptFromMin(s, posId, date) {
    const p = posById.get(posId);
    return isFullTime(s) || s.id === driver?.id || learners.includes(s) || posId === printer?.id || posId === driverPos?.id || (p && splitsHalves(p, date)) || p?.included_in_auto_schedule === false;
  }
  function fragments(date) {
    const out = [];
    for (const s of staff) {
      const byPos = new Map();
      for (const [b, id] of cell(date, s.id)) byPos.set(id, [...(byPos.get(id) || []), b]);
      for (const [id, bs] of byPos) if (bs.length === 1 && !exemptFromMin(s, id, date) && !isPinned(date, s.id, bs[0])) out.push({ s, posId: id, b: bs[0] });
    }
    return out;
  }
  // 二級的人那一格沒有三級的人在
  function orphans(date) {
    return staff.reduce((n, x) => n + [...cell(date, x.id)].filter(([b, id]) => level(x.id, id) === 2 && !someoneLevel3At(date, id, b)).length, 0);
  }
  function shiftOk(s, date) {
    const bs = [...cell(date, s.id).keys()];
    return isFullTime(s) || bs.length === 0 || (bs.length >= PT_MIN_BLOCKS && bs.length <= dayMaxBlocks(s) && lunchOk(bs));
  }
  function fixFragments(date) {
    const helpers = (s) => staff.filter((y) => y.id !== s.id && !isFullTime(y) && y.id !== driver?.id && !learners.includes(y));
    for (const { s, posId, b } of fragments(date)) {
      if (cell(date, s.id).get(b) !== posId) continue;
      const before = orphans(date);
      const tryChange = (change) => {
        const snap = snapshotDay(date);
        const ok = change() && shiftOk(s, date) && orphans(date) <= before;
        if (!ok) restoreDay(date, snap);
        return ok;
      };
      const bs = [...cell(date, s.id).keys()].sort((x, y) => x - y);
      const outer = b === bs[bs.length - 1] ? ALL_BLOCKS[ALL_BLOCKS.indexOf(b) + 1] : ALL_BLOCKS[ALL_BLOCKS.indexOf(b) - 1];
      const gaveAway = helpers(s).some((y) =>
        tryChange(() => {
          const mine = cell(date, y.id);
          if (mine.has(b) || ![b - BLOCK, b + BLOCK].some((n) => mine.get(n) === posId) || !availableBlocks(y, date).includes(b)) return false;
          unassign(s, date, b);
          if (!canDo(y, posId, date, b, { ignoreRemaining: true }) || !keepsSequence(y, date, b, posId)) return false;
          assign(y, date, b, posId);
          return shiftOk(y, date);
        }),
      );
      if (gaveAway) continue;
      const grew =
        outer !== undefined &&
        helpers(s).some((y) => {
          const ys = [...cell(date, y.id).keys()].sort((p, q) => p - q);
          if (ys.filter((x) => cell(date, y.id).get(x) === posId).length < 3) return false;
          return [ys[0], ys[ys.length - 1]]
            .filter((d) => cell(date, y.id).get(d) === posId && !isPinned(date, y.id, d))
            .some((d) =>
              tryChange(() => {
                if (cell(date, s.id).has(outer) || !availableBlocks(s, date).includes(outer)) return false;
                unassign(y, date, d);
                if (!canDo(s, posId, date, outer, { ignoreRemaining: true }) || !keepsSequence(s, date, outer, posId)) return false;
                assign(s, date, outer, posId);
                return shiftOk(y, date);
              }),
            );
        });
      if (grew) continue;
      tryChange(() => {
        unassign(s, date, b);
        return true;
      });
    }
  }

  // 同一個崗位換人接手時，時間要接在一起，不要中間空半小時又有人來（2026-11-29 Cynthia：無包裝）。
  // 例如兩人重疊做無包裝，一人 15:30 下班、另一人 16:00 才換過來：讓兩個人換崗位的時間各移半小時，每個人時數不變
  function handoffGaps(date, posId) {
    let n = 0;
    for (const half of [true, false]) {
      const c = [...win(posId, date)].filter((b) => isMorning(b) === half).sort((a, b) => a - b).map((b) => occ.get(date)?.get(k2(b, posId)) || 0);
      for (let k = 1; k <= Math.max(0, ...c); k++) n += c.filter((v, i) => v >= k && (i === 0 || c[i - 1] < k)).length - 1;
    }
    return n;
  }
  function smoothHandoffs(date) {
    const movable = (s, posId) =>
      posId !== printer?.id && posId !== driverPos?.id && posById.get(posId)?.included_in_auto_schedule !== false && !(isFullTime(s) && mains(s).includes(posId));
    const edges = () =>
      staff.flatMap((s) => {
        const bs = [...cell(date, s.id)].sort((a, b) => a[0] - b[0]);
        const out = [];
        for (let i = 1; i < bs.length; i++) {
          const [b0, a] = bs[i - 1];
          const [b1, c] = bs[i];
          if (a === c || !movable(s, a) || !movable(s, c) || isPinned(date, s.id, b0) || isPinned(date, s.id, b1)) continue;
          out.push({ s, b: b0, from: a, to: c }, { s, b: b1, from: c, to: a });
        }
        return out;
      });
    const stillOk = (date, b, posId) =>
      staff.every((x) => cell(date, x.id).get(b) !== posId || level(x.id, posId) !== 2 || someoneLevel3At(date, posId, b));
    const halvesOk = (p) => !needsBothHalves(p, date) || (halfUsed(p, date, true) > 0 && halfUsed(p, date, false) > 0);
    for (let round = 0; round < 50; round++) {
      let improved = false;
      const es = edges();
      for (const e1 of es) {
        for (const e2 of es) {
          if (e1.s === e2.s || e1.from !== e2.to || e1.to !== e2.from) continue;
          const ids = [e1.from, e1.to];
          const before = ids.reduce((n, id) => n + handoffGaps(date, id), 0);
          if (before === 0) continue;
          const halvesBefore = ids.map((id) => halvesOk(posById.get(id)));
          const fragBefore = fragments(date).length;
          for (const e of [e1, e2]) {
            unassign(e.s, date, e.b);
            assign(e.s, date, e.b, e.to);
          }
          const ok =
            [e1, e2].every((e) => canDo(e.s, e.to, date, e.b, { ignoreRemaining: true }) && keepsSequence(e.s, date, e.b, e.to) && stillOk(date, e.b, e.from)) &&
            ids.every((id, i) => !halvesBefore[i] || halvesOk(posById.get(id))) &&
            ids.reduce((n, id) => n + handoffGaps(date, id), 0) < before &&
            fragments(date).length <= fragBefore;
          if (ok) {
            improved = true;
            break;
          }
          for (const e of [e1, e2]) {
            unassign(e.s, date, e.b);
            assign(e.s, date, e.b, e.from);
          }
        }
        if (improved) break;
      }
      if (!improved) return;
    }
  }

  // 排班順序差距：排序後面的人比前面的人多出來的時數加總
  function orderGapNow() {
    const hs = staff.filter((s) => !isFullTime(s) && s.id !== driver?.id && !learners.includes(s)).map((s) => ({ rank: ORDER_RANK[s.schedule_order] ?? 1, h: weekBlocks.get(s.id) / 2 }));
    return hs.reduce((sum, lo) => sum + hs.filter((hi) => hi.rank < lo.rank).reduce((a, hi) => a + Math.max(0, lo.h - hi.h), 0), 0);
  }

  // 週六 PT：B組、A組交錯，各組裡離上次上週六最久的先，同樣再照排班順序
  function saturdayRank(s) {
    const group = (g) =>
      staff
        .filter((x) => !isFullTime(x) && x.can_work_saturday && x.saturday_group === g)
        .sort((a, b) => bySaturdayRotation(a, b) || (ORDER_RANK[a.schedule_order] ?? 1) - (ORDER_RANK[b.schedule_order] ?? 1));
    const b = group("多");
    const a = group("少");
    const order = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (b[i]) order.push(b[i].id);
      if (a[i]) order.push(a[i].id);
    }
    const i = order.indexOf(s.id);
    return i === -1 ? 999 : i;
  }

  // 找一段班：在可上班範圍裡、3～6 小時（不含午休）、每一格都排得到工作、包含已經先放好的任務格子；
  // 能排到的時數越多越好，一樣多時主要崗位的格子多的優先，再來挑那段時間同崗位人比較少的（大家上班時間錯開，
  // 有人 9 點、有人 10 點、有人下午，2026-11-27 Cynthia 決議），最後越早開始越好
  // 每週時數不夠排滿每一天的人（例如只有李睿懷會箱出貨），整週調整時可以讓他每天少排一點、多上幾天，
  // 每天不一定一樣長（2026-11-28 Cynthia）
  // 新人有設「每週學習幾天」就只排那幾天（2026-11-29 Cynthia）
  function maxDays(s) {
    return Math.min(PT_MAX_DAYS, s.learning_days_per_week || PT_MAX_DAYS);
  }
  // 這週別天已經上班幾天
  function workDays(s, date) {
    return openDates.filter((d) => d !== date && grid.get(k2(d, s.id))?.size).length;
  }

  // 人員設定可以單獨設每天最少、最多幾小時（2026-12-23 Cynthia：李睿懷一月拉滿，每天至少 7 小時）；沒設照 PT 3～6 小時
  function dayMaxBlocks(s) {
    const max = s.daily_max_hours ? Math.max(PT_MIN_BLOCKS, Math.round(Number(s.daily_max_hours) * 2)) : PT_MAX_BLOCKS;
    if (!extraOff.has(`${s.id}|shorten`)) return Math.max(max, dayMinBlocks(s));
    const days = openDates.filter((d) => !onLeave(s, d) && availableBlocks(s, d).length > 0).length;
    return Math.min(max, Math.max(PT_MIN_BLOCKS, Math.floor(weeklyMaxBlocks(s) / Math.max(1, days))));
  }
  function dayMinBlocks(s) {
    return s.daily_min_hours ? Math.max(PT_MIN_BLOCKS, Math.round(Number(s.daily_min_hours) * 2)) : PT_MIN_BLOCKS;
  }

  // 同一個排班順序裡，會做「上午或下午還沒人」崗位的人先排，不然別人先把出貨排滿，他就沒有工作可以搭配（2026-11-28 箱出貨）
  function coversOpenHalves(s, date) {
    return positions.filter((p) => needsBothHalves(p, date) && level(s.id, p.id) >= 2 && [true, false].some((m) => halfUsed(p, date, m) === 0)).length;
  }

  function bestShift(s, date, maxBlocks, isDriver) {
    const avail = availableBlocks(s, date);
    const minBlocks = isDriver ? 1 : PT_MIN_BLOCKS;
    if (avail.length === 0 || maxBlocks < minBlocks) return null;
    const fixed = cell(date, s.id);
    const fixedBlocks = [...fixed.keys()];
    const driverBlocks = isDriver ? [...win(driverPos.id, date)].filter((b) => avail.includes(b)) : [];
    // 箱出貨上午或下午還沒人時，能補到那一邊的班優先（不然先排的人挑了最長的班，會箱出貨的人反而湊不成班）
    const openHalves = new Set(
      positions
        .filter((p) => needsBothHalves(p, date))
        .flatMap((p) => [true, false].filter((m) => halfUsed(p, date, m) === 0).map((m) => k2(p.id, m))),
    );
    const windows = [];
    for (let i = 0; i < avail.length; i++) {
      for (let j = i + minBlocks - 1; j < avail.length && j - i + 1 <= maxBlocks; j++) windows.push(avail.slice(i, j + 1));
    }
    windows.sort((a, b) => b.length - a.length);
    let best = null;
    for (const blocks of windows) {
      // 每格都要有工作，班的長度就是格數：補到的邊已經最多、又比較短的班不可能贏，不用試
      if (best && best.score[1] >= openHalves.size && blocks.length < best.score[2]) break;
      if (fixedBlocks.some((b) => !blocks.includes(b)) || driverBlocks.some((b) => !blocks.includes(b))) continue;
      if (!lunchOk(blocks)) continue;
      const plan = simulate(s, date, blocks, isDriver);
      if (!plan) continue;
      const halves = new Set(plan.map(([b, id]) => `${id}|${isMorning(b)}`).filter((k) => openHalves.has(k))).size;
      const mainCount = plan.filter(([, id]) => mains(s).includes(id)).length;
      const crowd = plan.reduce((sum, [b, id]) => sum + (occ.get(date)?.get(k2(b, id)) || 0), 0);
      const pairs = !pairAware ? 0 : plan.filter(([b, id]) => !fixed.has(b) && underStaffed(date, id, b)).length;
      // 先補沒人的格子，再越晚越好
      const lead = !leadAware || !isLead(s) ? 0 : plan.filter(([b, id]) => !fixed.has(b) && id === shippingPos?.id && leadGapBlocks(date).includes(b)).length;
      const tail = !tailAware ? 0 : plan.reduce((n, [b, id]) => n + (id !== tailPos.id ? 0 : b + (occ.get(date)?.get(k2(b, id)) > 0 ? 0 : 100000)), 0);
      // 有設每天最少時數的人，排得到那麼長的班優先（2026-12-23 李睿懷至少 7 小時）；排不到還是照一般 3 小時起排
      const meetsMin = plan.length >= dayMinBlocks(s) ? 1 : 0;
      const score = [meetsMin, lead, halves, plan.length, tail, mainCount, pairs, -crowd, -blocks[0]];
      const k = best ? score.findIndex((v, n) => v !== best.score[n]) : -1;
      if (!best || (k !== -1 && score[k] > best.score[k])) best = { plan, score };
    }
    return best?.plan ?? null;
  }

  function unassign(s, date, b) {
    const posId = cell(date, s.id).get(b);
    cell(date, s.id).delete(b);
    occAdd(s, date, b, posId, -1);
    remaining.set(k2(date, posId), remaining.get(k2(date, posId)) + 1);
    weekBlocks.set(s.id, weekBlocks.get(s.id) - 1);
  }

  // 試排一段班：每格挑一個崗位，有任何一格沒工作就不行。挑到後面排不下去時回頭換前面的崗位再試
  // （一天最多兩個崗位、不能跳回，所以只有換崗位的那幾格會分岔）；試完把狀態還原
  function simulate(s, date, blocks, isDriver) {
    const plan = [];
    const fixed = new Set(cell(date, s.id).keys());
    // 只上半天（沒跨午休）的班只做一個崗位（2026-11-28 Cynthia：半天班又分兩個崗位不合理）
    const onePosition = !isDriver && fixed.size === 0 && blocks.every((b) => isMorning(b) === isMorning(blocks[0]));
    let steps = 0;
    const dfs = (i) => {
      if (i === blocks.length) return true;
      if (++steps > 400) return false;
      const b = blocks[i];
      if (cell(date, s.id).has(b)) {
        plan.push([b, cell(date, s.id).get(b)]);
        if (dfs(i + 1)) return true;
        plan.pop();
        return false;
      }
      const options = positionOptions(s, date, b, mains(s));
      if (isDriver && canDo(s, driverPos.id, date, b) && keepsSequence(s, date, b, driverPos.id)) options.unshift(driverPos.id);
      for (const posId of [...new Set(options)]) {
        if (onePosition && plan.length && posId !== plan[0][1]) continue;
        assign(s, date, b, posId);
        plan.push([b, posId]);
        if (dfs(i + 1)) return true;
        plan.pop();
        unassign(s, date, b);
      }
      return false;
    };
    const ok = dfs(0);
    if (ok) for (const [b] of plan) if (!fixed.has(b)) unassign(s, date, b);
    return ok ? plan : null;
  }

  // ── 同一個排班順序的 PT 時數平均一點：時數多的人把一天的班讓給時數少、那天有空的人，崗位不能多缺（2026-11-30 Cynthia：
  // 李玄鳳、葉翠茹都是最後才排，以前時數一樣就照名字，李玄鳳每次先挑）。週六照輪流，不換；有任務的那天不換
  const regulars = staff.filter((s) => !isFullTime(s) && s.id !== driver?.id && !learners.includes(s));
  const rankOf = (s) => ORDER_RANK[s.schedule_order] ?? 1;
  const taskOn = (s, date) => [...cell(date, s.id).values()].some((id) => posById.get(id)?.included_in_auto_schedule === false);
  const tryBalance = () => {
    for (const hi of [...regulars].sort((a, b) => weekBlocks.get(b.id) - weekBlocks.get(a.id))) {
      for (const lo of [...regulars].sort((a, b) => weekBlocks.get(a.id) - weekBlocks.get(b.id))) {
        const gap = weekBlocks.get(hi.id) - weekBlocks.get(lo.id);
        if (hi === lo || rankOf(hi) !== rankOf(lo) || gap <= 0) continue;
        for (const date of openDates) {
          // 有設每天最少時數的人（例如李睿懷一月拉滿）不讓班
          if (date === saturday || hi.daily_min_hours || !cell(date, hi.id).size || cell(date, lo.id).size || taskOn(hi, date) || pinnedDay(date, hi.id)) continue;
          if (lo.auto_schedule_weekdays === false || onLeave(lo, date) || workDays(lo, date) >= PT_MAX_DAYS) continue;
          const before = shortBlocks(date);
          const orphanBefore = orphans(date);
          const snap = snapshotDay(date);
          for (const b of [...cell(date, hi.id).keys()]) unassign(hi, date, b);
          const shift = bestShift(lo, date, dayMaxBlocks(lo), false);
          if (shift) for (const [b, posId] of shift) assign(lo, date, b, posId);
          fixFragments(date);
          if (shift && shortBlocks(date) <= before && orphans(date) <= orphanBefore && Math.abs(weekBlocks.get(hi.id) - weekBlocks.get(lo.id)) < gap) {
            smoothHandoffs(date);
            return true;
          }
          restoreDay(date, snap);
        }
      }
    }
    return false;
  };
  for (let round = 0; round < 30 && tryBalance(); round++);
  // 人數搭配放在最後：每天重試、整週平均時數都做完才調，不然調好的又被改掉
  if (input.pairUp && pairPositions.length) for (const d of openDates) pairUp(d);
  if (input.pairUp) for (const d of openDates) tailFill(d);
  if (input.pairUp) for (const d of openDates) concentrateTail(d);
  if (input.pairUp) for (const d of openDates) leadFill(d);
  for (const d of openDates) taskMinFill(d);
  if (input.pairUp) for (const d of openDates) fullTimeFill(d);
  if (input.pairUp) for (const d of openDates) fullTimeSwap(d);
  if (input.pairUp) for (const d of openDates) fullTimeNoIdle(d);
  for (const d of openDates) {
    for (const x of shortTaskers(d)) {
      warnings.push({ type: "task", date: d, ptId: x.id, message: `${dayLabel(d)} ${x.name} 只有任務 ${cell(d, x.id).size / 2} 小時，不到 3 小時（他會做的崗位都排滿了，跟別人換也換不過來）：請手動調整` });
    }
  }
  // 正職補過了，「沒有工作」的提醒照最後的班重算：補滿就拿掉
  for (let i = warnings.length - 1; i >= 0; i--) {
    const w = warnings[i];
    const f = w.type === "surplus" && fullTimers.find((x) => x.id === w.ptId);
    if (!f) continue;
    const idle = availableBlocks(f, w.date).filter((b) => !cell(w.date, f.id).has(b));
    if (!idle.length) warnings.splice(i, 1);
    else w.message = w.message.replace(/有 [\d.]+ 小時沒有工作（[^起]*起/, `有 ${idle.length / 2} 小時沒有工作（${idle.map(fmt).join("、")} 起`);
  }
  for (const date of swappedDays) {
    for (const f of fullTimers) {
      const idle = availableBlocks(f, date).filter((b) => !cell(date, f.id).has(b));
      if (!cell(date, f.id).size || !idle.length || warnings.some((w) => w.type === "surplus" && w.date === date && w.ptId === f.id)) continue;
      warnings.push({ type: "surplus", date, ptId: f.id, message: `${dayLabel(date)} 正職 ${f.name} 有 ${idle.length / 2} 小時沒有工作（${idle.map(fmt).join("、")} 起；上午、下午換崗位後空出來的）` });
    }
  }
  for (const { date, f, p, half } of flips) {
    const idle = availableBlocks(f, date).filter((b) => !cell(date, f.id).has(b));
    const i = warnings.findIndex((w) => w.type === "surplus" && w.date === date && w.ptId === f.id);
    if (i >= 0) warnings.splice(i, 1);
    if (idle.length) {
      warnings.push({
        type: "surplus",
        date,
        ptId: f.id,
        message: `${dayLabel(date)} 正職 ${f.name} 有 ${idle.length / 2} 小時沒有工作（${idle.map(fmt).join("、")} 起；${half ? "上午" : "下午"}改做${p.name}，讓上午、下午都有人搭配）`,
      });
    }
  }

  // ── 提醒
  for (const d of openDates) {
    for (const p of positions) {
      const total = cap.get(k2(d, p.id)) || 0;
      const left = remaining.get(k2(d, p.id)) || 0;
      // 任務崗位只照本週任務排，沒登記任務的日子不算缺
      if (p.included_in_auto_schedule === false) continue;
      if (needsBothHalves(p, d)) {
        for (const morning of [true, false]) {
          if (halfUsed(p, d, morning) === 0) {
            warnings.push({ type: "shortage", date: d, positionId: p.id, message: `${dayLabel(d)} ${p.name} ${morning ? "上午" : "下午"}沒有人（要上午、下午都有人）` });
          }
        }
      }
      if (left > 0 && pairUnused.has(k2(d, p.id))) {
        warnings.push({
          type: "pairing",
          date: d,
          positionId: p.id,
          message: `${dayLabel(d)} ${p.name} 少排 ${left / 2} 小時（上限 ${total / 2} 小時，排了 ${(total - left) / 2} 小時）：為了上午、下午都有 ${minStaff(p.id)} 人搭配，多出來的時間沒人能接`,
        });
      } else if (total > 0 && left > 0) {
        warnings.push({
          type: "shortage",
          date: d,
          positionId: p.id,
          message: `${dayLabel(d)} ${p.name} 還差 ${left / 2} 小時（上限 ${total / 2} 小時，排了 ${(total - left) / 2} 小時）`,
        });
      }
    }
  }
  // 崗位優先順序：出貨、無包裝 → 正職學新崗位 → 一倉；一倉平日一週最多一天沒排（出貨優先日或真的排不到人），兩天以上提醒
  // （2026-12-24 Cynthia）
  const inboundPos = positions.find((p) => p.name === "一倉進退貨處理");
  if (inboundPos) {
    const missed = openDates.filter((d) => !saturdayDates.has(d) && (cap.get(k2(d, inboundPos.id)) || 0) > 0 && (remaining.get(k2(d, inboundPos.id)) || 0) >= cap.get(k2(d, inboundPos.id)));
    if (missed.length > 1) {
      warnings.push({ type: "shortage", date: missed[0], positionId: inboundPos.id, message: `本週平日一倉進退貨處理有 ${missed.length} 天沒排到人（${missed.map(dayLabel).join("、")}），一週最多只能少一天，請手動調整` });
    }
  }
  // 人數不夠的時段（連在一起的併成一段），順便算要每段都夠人，這個崗位那天時數至少要設多少
  for (const d of openDates) {
    for (const p of pairPositions) {
      const total = cap.get(k2(d, p.id)) || 0;
      if (total === 0) continue;
      const k = minStaff(p.id);
      const W = [...win(p.id, d)].sort((a, b) => a - b);
      const runs = [];
      for (const b of W) {
        const n = occ.get(d)?.get(k2(b, p.id)) || 0;
        if (n >= k) continue;
        const last = runs[runs.length - 1];
        if (last && last.end === b && last.n === n && isMorning(b) === isMorning(last.start)) last.end = b + BLOCK;
        else runs.push({ start: b, end: b + BLOCK, n });
      }
      if (runs.length === 0) continue;
      const need = W.length * k;
      const left = remaining.get(k2(d, p.id)) || 0;
      // 時數不夠整天都這麼多人：上午、下午各有 2 小時夠人、沒有沒人的時段就好，不提醒
      if (need > total && left <= 0) {
        const thin = [true, false].filter((m) => halfPaired(d, p.id, m) < halfPairTarget(d, p.id, m));
        const empty = runs.filter((r) => r.n === 0);
        if (thin.length === 0 && empty.length === 0) continue;
        const parts = [
          ...thin.map((m) => `${m ? "上午" : "下午"} ${k} 人一起做只有 ${halfPaired(d, p.id, m) / 2} 小時`),
          ...empty.map((r) => `${fmt(r.start)}-${fmt(r.end)} 沒有人`),
        ];
        warnings.push({
          type: "pairing",
          date: d,
          positionId: p.id,
          message: `${dayLabel(d)} ${p.name} ${parts.join("、")}（時數 ${total / 2} 小時不夠整天 ${k} 人，上午、下午各至少要 ${HALF_PAIR_MIN_BLOCKS / 2} 小時 ${k} 人一起做）：排不開，請手動調整`,
        });
        continue;
      }
      const advice = left > 0 ? `這天${p.name}人手本來就不夠（還差 ${left / 2} 小時）` : need > total ? `要每段都 ${k} 人，這天時數至少要設 ${need / 2} 小時（現在 ${total / 2} 小時）` : "時數夠，但排不開，請手動調整";
      warnings.push({
        type: "pairing",
        date: d,
        positionId: p.id,
        message: `${dayLabel(d)} ${p.name} ${runs.map((r) => `${fmt(r.start)}-${fmt(r.end)} ${r.n === 0 ? "沒有人" : `只有 ${r.n} 人`}`).join("、")}（設定至少 ${k} 人）：${advice}`,
      });
    }
  }
  // 出貨沒有正職或 B組帶的時段（連在一起的併成一段）
  for (const d of openDates) {
    const runs = [];
    for (const b of leadGapBlocks(d).sort((x, y) => x - y)) {
      const last = runs[runs.length - 1];
      if (last && last.end === b) last.end = b + BLOCK;
      else runs.push({ start: b, end: b + BLOCK });
    }
    if (runs.length) {
      warnings.push({
        type: "pairing",
        date: d,
        positionId: shippingPos.id,
        message: `${dayLabel(d)} 出貨 ${runs.map((r) => `${fmt(r.start)}-${fmt(r.end)}`).join("、")} 沒有${leadSet ? "出貨帶班" : "正職或 B組"}的人帶（PT 時數不加，換不過來）：請手動調整`,
      });
    }
  }
  // 車趟的人天天上班，不跟其他 PT 比
  // 新人學習天數沒排滿的提醒（那幾天老手沒做他要學的崗位，或他沒空）
  for (const x of learners) {
    const days = openDates.filter((d) => grid.get(k2(d, x.id))?.size).length;
    if (days < maxDays(x)) warnings.push({ type: "order", ptId: x.id, message: `新人 ${x.name} 這週只排到 ${days} 天（設每週學習 ${x.learning_days_per_week} 天）：會做的三級老手那幾天沒做他要學的崗位，或他沒空` });
  }
  const ptHours = staff.filter((s) => !isFullTime(s) && s.id !== driver?.id && !learners.includes(s)).map((s) => ({ s, h: weekBlocks.get(s.id) / 2 }));
  for (const lo of ptHours) {
    const ahead = ptHours.filter((hi) => (ORDER_RANK[hi.s.schedule_order] ?? 1) < (ORDER_RANK[lo.s.schedule_order] ?? 1) && hi.h < lo.h);
    if (ahead.length === 0) continue;
    const label = (s) => (s.schedule_order === "最後" ? "最後才排" : s.schedule_order || "一般");
    warnings.push({
      type: "order",
      ptId: lo.s.id,
      message: `排班順序：${lo.s.name}（${label(lo.s)}）本週 ${lo.h} 小時，比 ${ahead.map((x) => `${x.s.name}（${label(x.s)}）${x.h} 小時`).join("、")}多`,
    });
  }
  const missingByName = new Map();
  for (const k of missingAvail) {
    const [name, date] = k.split("|");
    missingByName.set(name, [...(missingByName.get(name) || []), date]);
  }
  for (const [name, dates] of missingByName) {
    warnings.push({ type: "missing_availability", message: `${name} 有 ${dates.length} 天沒有登記可上班時間，先當全天可上班：${dates.map(dayLabel).join("、")}` });
  }

  // 輸出：每人每天的工作段落（連續同崗位的格子合併）
  const segments = [];
  for (const [k, blocks] of grid) {
    const [date, ptId] = k.split("|");
    const sorted = [...blocks.entries()].sort((a, b) => a[0] - b[0]);
    for (const [b, posId] of sorted) {
      const last = segments[segments.length - 1];
      if (last && last.date === date && last.pt_id === ptId && last.position_id === posId && toMin(last.end) === b) last.end = fmt(b + BLOCK);
      else segments.push({ date, pt_id: ptId, position_id: posId, start: fmt(b), end: fmt(b + BLOCK) });
    }
  }
  return {
    segments,
    warnings,
    hoursByStaff: Object.fromEntries([...weekBlocks].map(([id, n]) => [id, n / 2])),
    capByDayPosition: Object.fromEntries([...cap].map(([k, n]) => [k, n / 2])),
    filledByDayPosition: Object.fromEntries([...cap].map(([k, n]) => [k, (n - (remaining.get(k) || 0)) / 2])),
    shortBlocks: openDates.reduce((sum, d) => sum + shortBlocks(d), 0),
    orderGap: orderGapNow(),
    // 整週調整用：哪天哪個崗位缺、誰那天有空沒排、誰哪天有上班
    shortCells: openDates.flatMap((d) => shortOf(d).map((p) => ({ date: d, positionId: p.id }))),
    idleCapable: (date, posId) =>
      staff.filter((x) => !isFullTime(x) && x.id !== driver?.id && level(x.id, posId) === 3 && !onLeave(x, date) && !grid.get(k2(date, x.id))?.size),
    workDates: (ptId) => openDates.filter((d) => grid.get(k2(d, ptId))?.size),
    // 每週時數快用完、會做這個崗位的人（每天少排一點才可能多上幾天）
    capable: (posId) =>
      staff.filter(
        (x) => !isFullTime(x) && x.id !== driver?.id && level(x.id, posId) === 3 && weekBlocks.get(x.id) > weeklyMaxBlocks(x) - PT_MIN_BLOCKS,
      ),
    saturday,
    taskOpenings,
    // 週六上班的正職和補休日（試排頁讓使用者手動改補休日用）
    saturdayDuty: saturdayFullTime ? { ptId: saturdayFullTime.id, offDate: fullTimeDayOff.get(saturdayFullTime.id) ?? null } : null,
  };
}

// 整週調整（2026-11-27）：一天一天排時，每週時數有限的人可能在不缺他的日子就把時數用完（例如林清瑞請假那幾天，
// 只剩李睿懷會箱出貨，他卻在週一就排了班）。某天有崗位缺、會做的三級 PT 那天有空卻沒排時，試著讓他每天少排一點，或別天不排、
// 整週重排；缺的時數有變少就用（不缺人優先，排班順序變差會提醒，2026-11-21 Cynthia 決議），
// 缺的一樣多時排班順序有變好才用。最多試 MAX_WEEK_TRIALS 次
const MAX_WEEK_TRIALS = 20;

// 本週任務沒指定人或人數不夠：自動從會做、有空的 PT 裡挑（2026-11-29 Cynthia：不缺人優先、只挑 PT）
function pickTaskStaff(input) {
  const picked = new Map(); // 第幾筆任務 -> 自動挑的人
  const withPicks = () => ({
    ...input,
    taskRequests: (input.taskRequests || []).map((r, i) => ({ ...r, pt_ids: [...(r.pt_ids || []), ...(picked.get(i) || [])] })),
  });
  const rank = new Map((input.staff || []).map((s) => [s.id, ORDER_RANK[s.schedule_order] ?? 1]));
  const name = new Map((input.staff || []).map((s) => [s.id, s.name]));
  const notes = [];
  const skip = new Set();
  // 同一組人選排過就記住結果，不重排（一週要排好幾十次，每次都要好幾百毫秒）
  const pickKey = () => JSON.stringify([...picked].filter(([, ids]) => ids.length).sort((a, b) => a[0] - b[0]));
  const baseMemo = new Map();
  const weekMemo = new Map();
  const baseFor = () => {
    const k = pickKey();
    if (!baseMemo.has(k)) baseMemo.set(k, scheduleOnce({ ...withPicks(), extraDaysOff: new Set() }));
    return baseMemo.get(k);
  };
  const weekFor = () => {
    const k = pickKey();
    if (!weekMemo.has(k)) weekMemo.set(k, weekBest(withPicks(), baseFor()));
    return weekMemo.get(k);
  };
  for (let seats = 0; seats < 40; seats++) {
    const base = baseFor();
    const opening = base.taskOpenings.find((o) => !skip.has(o.index));
    if (!opening) break;
    if (opening.candidates.length === 0) {
      notes.push({ type: "task", date: opening.date, message: `${opening.label} 還差 ${opening.missing} 人，沒有其他會做、那段時間有空的 PT，請手動安排` });
      skip.add(opening.index);
      continue;
    }
    let choice = null;
    // 只有一個人選、這筆還沒有人時不用比，直接排他
    if (opening.candidates.length === 1 && opening.filled === 0) choice = { id: opening.candidates[0] };
    for (const id of choice ? [] : opening.candidates) {
      picked.set(opening.index, [...(picked.get(opening.index) || []), id]);
      // 用整週調整後的結果比（只排一次的話，整週調整能補回來的缺口會讓大家看起來一樣）
      const short = weekFor().shortBlocks;
      picked.get(opening.index).pop();
      if (!choice || short < choice.short || (short === choice.short && rank.get(id) < rank.get(choice.id))) choice = { id, short };
    }
    // 一筆任務總時數固定，第二個人起只是分著做：排了反而讓其他崗位缺更多（例如會箱出貨的人被拉去做任務）就不排
    // （2026-11-30 Cynthia：批發訂單一筆總共 3 小時）
    if (opening.filled > 0 && choice.short > weekFor().shortBlocks) {
      notes.push({ type: "task", date: opening.date, message: `${opening.label} 登記 ${opening.filled + opening.missing} 人，只排了 ${opening.filled} 人：再加人分著做會讓其他崗位缺人，總時數由已經排的人做完` });
      skip.add(opening.index);
      continue;
    }
    picked.set(opening.index, [...(picked.get(opening.index) || []), choice.id]);
    notes.push({ type: "task", date: opening.date, ptId: choice.id, message: `${opening.label} 自動安排 ${name.get(choice.id)}` });
  }
  return { input: withPicks(), notes, week: weekFor() };
}

function weekBest(input, first) {
  let extraDaysOff = new Set();
  let best = first ?? scheduleOnce({ ...input, extraDaysOff });
  const tried = new Set();
  for (let trials = 0; trials < MAX_WEEK_TRIALS; trials++) {
    const candidates = best.shortCells.flatMap(({ date, positionId }) =>
      [...best.idleCapable(date, positionId), ...best.capable(positionId)].flatMap((s) => [
        `${s.id}|shorten`,
        // 週六也可以試著不排：只有他會做的崗位平日缺人、週六他做的事別人能做時，他週六休、平日多上一天（2026-11-30 Cynthia：12/14 箱出貨）
        ...best.workDates(s.id).filter((d) => d !== date).map((d) => k2(s.id, d)),
      ]),
    );
    const key = candidates.find((k) => !tried.has(k) && !extraDaysOff.has(k));
    if (!key) break;
    // 同一個人的選項（每天少排一點、哪天不排）一起試，挑最好的：照日期先試到的那天不一定最好（2026-11-30：李睿懷週一不排只少缺一點，週六不排才夠）
    const person = key.split("|")[0];
    const group = [...new Set(candidates.filter((k) => k.split("|")[0] === person && !tried.has(k) && !extraDaysOff.has(k)))];
    let pick = null;
    for (const k of group) {
      tried.add(k);
      const attemptOff = new Set([...extraDaysOff, k]);
      const attempt = scheduleOnce({ ...input, extraDaysOff: attemptOff });
      const than = pick?.attempt ?? best;
      if (attempt.shortBlocks < than.shortBlocks || (attempt.shortBlocks === than.shortBlocks && attempt.orderGap < than.orderGap)) pick = { attempt, attemptOff };
    }
    trials += group.length - 1;
    if (pick) {
      best = pick.attempt;
      extraDaysOff = pick.attemptOff;
    }
  }
  return { ...best, extraDaysOff };
}

export function generateHourSchedule(rawInput) {
  const { input, notes, week } = pickTaskStaff(rawInput);
  // 整週排好後再做一次人數搭配（崗位有設同時至少幾人時）、無包裝排到最後
  const best = scheduleOnce({ ...input, extraDaysOff: week.extraDaysOff, pairUp: true });
  const { segments, hoursByStaff, capByDayPosition, filledByDayPosition, saturdayDuty } = best;
  const warnings = [...notes, ...best.warnings];
  return { segments, warnings, hoursByStaff, capByDayPosition, filledByDayPosition, saturdayDuty };
}
