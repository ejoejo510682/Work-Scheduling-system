"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { addDays, formatDateLabel, WEEKDAY_LABELS } from "@/lib/date";
import { AVAILABILITY_RANGES, type AvailabilityRange, type EmploymentType } from "@/lib/constants";
import { EmploymentTypeBadge } from "@/components/admin/EmploymentTypeBadge";

type Pt = { id: string; name: string; employment_type: EmploymentType };
type Availability = { pt_id: string; date: string; range: string; filled_by: string | null; start_time: string | null; end_time: string | null };
type Times = { start: string; end: string };

const CUSTOM = "自己填時間";
// 半小時一格，午休 12:30-13:30 不能選
const TIME_OPTIONS = ["08:30", "09:00", "09:30", "10:00", "10:30", "11:00", "11:30", "12:00", "12:30", "13:30", "14:00", "14:30", "15:00", "15:30", "16:00", "16:30", "17:00", "17:30"];
const showTime = (t: string) => t.replace(/^0/, "");
// 舊版排班只看上午／下午，照填的時間換算
const rangeOf = ({ start, end }: Times): AvailabilityRange => (end <= "12:30" ? "只上午" : start >= "13:30" ? "只下午" : "全天");

const rangeStyles: Record<string, string> = {
  全天: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-300",
  只上午: "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-300",
  只下午: "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-300",
  全天休假: "bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-400",
  [CUSTOM]: "bg-sky-100 text-sky-800 dark:bg-sky-900 dark:text-sky-300",
};

type DayLimit = { maxDays: number | null; fromWeek: string };

const DAY_LIMIT_OPTIONS = [3, 2, 1];

export function AvailabilityGrid({
  monday,
  pt,
  initialAvailability,
  initialDayLimits,
}: {
  monday: string;
  pt: Pt[];
  initialAvailability: Availability[];
  initialDayLimits: Record<string, DayLimit>;
}) {
  const [dayLimits, setDayLimits] = useState<Record<string, DayLimit>>(initialDayLimits);

  async function handleLimitChange(ptId: string, maxDays: number | null) {
    const key = `${ptId}:limit`;
    setSavingKey(key);
    const supabase = createClient();
    const { error } = await supabase
      .from("pt_weekly_day_limits")
      .upsert({ pt_id: ptId, week_start: monday, max_days: maxDays, updated_at: new Date().toISOString() }, { onConflict: "pt_id,week_start" });
    setSavingKey(null);
    if (error) {
      alert(`儲存失敗：${error.message}`);
      return;
    }
    setDayLimits((prev) => ({ ...prev, [ptId]: { maxDays, fromWeek: monday } }));
    router.refresh();
  }

  const router = useRouter();
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));

  const [ranges, setRanges] = useState<Map<string, AvailabilityRange>>(
    new Map(
      initialAvailability.map((a) => [`${a.pt_id}:${a.date}`, a.range as AvailabilityRange]),
    ),
  );
  const [filledBy, setFilledBy] = useState<Map<string, string>>(
    new Map(initialAvailability.filter((a) => a.filled_by).map((a) => [`${a.pt_id}:${a.date}`, a.filled_by as string])),
  );
  const [times, setTimes] = useState<Map<string, Times>>(
    new Map(
      initialAvailability
        .filter((a) => a.start_time && a.end_time)
        .map((a) => [`${a.pt_id}:${a.date}`, { start: a.start_time!.slice(0, 5), end: a.end_time!.slice(0, 5) }]),
    ),
  );
  // 選了「自己填時間」、還沒選好時間的格子（兩個時間都選好才存）
  const [drafts, setDrafts] = useState<Map<string, Partial<Times>>>(new Map());
  const [savingKey, setSavingKey] = useState<string | null>(null);

  function handleSelect(ptId: string, date: string, value: string) {
    const key = `${ptId}:${date}`;
    if (value === CUSTOM) {
      setDrafts((prev) => new Map(prev).set(key, {}));
      return;
    }
    setDrafts((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    handleChange(ptId, date, value as AvailabilityRange, null);
  }

  function handleTime(ptId: string, date: string, part: Partial<Times>) {
    const key = `${ptId}:${date}`;
    const t = { ...(drafts.get(key) ?? times.get(key)), ...part };
    if (!t.start || !t.end || t.start >= t.end) {
      setDrafts((prev) => new Map(prev).set(key, t));
      return;
    }
    handleChange(ptId, date, rangeOf(t as Times), t as Times);
  }

  async function handleChange(ptId: string, date: string, range: AvailabilityRange, t: Times | null) {
    const key = `${ptId}:${date}`;
    setSavingKey(key);

    const supabase = createClient();
    // filled_by 由資料庫依登入帳號填入，存完讀回來顯示
    const { data, error } = await supabase
      .from("pt_daily_availability")
      .upsert({ pt_id: ptId, date, range, start_time: t?.start ?? null, end_time: t?.end ?? null }, { onConflict: "pt_id,date" })
      .select("filled_by")
      .single();

    setSavingKey(null);

    if (error) {
      alert(`儲存失敗：${error.message}`);
      return;
    }

    setRanges((prev) => new Map(prev).set(key, range));
    setTimes((prev) => {
      const next = new Map(prev);
      if (t) next.set(key, t);
      else next.delete(key);
      return next;
    });
    setDrafts((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    if (data?.filled_by) setFilledBy((prev) => new Map(prev).set(key, data.filled_by));
    router.refresh();
  }

  if (pt.length === 0) {
    return <p className="mt-6 text-sm text-zinc-600 dark:text-zinc-400">還沒有人員資料。</p>;
  }

  return (
    <div className="mt-6 overflow-x-auto rounded border border-zinc-200 dark:border-zinc-800">
      <table className="text-sm">
        <thead className="bg-zinc-100 dark:bg-zinc-800">
          <tr>
            <th className="sticky left-0 bg-zinc-100 px-3 py-2 text-left dark:bg-zinc-800">人員</th>
            <th className="px-3 py-2 text-left whitespace-nowrap">本週最多</th>
            {days.map((date, i) => (
              <th key={date} className="px-3 py-2 text-left whitespace-nowrap">
                週{WEEKDAY_LABELS[i]} {formatDateLabel(date)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {pt.map((person) => (
            <tr key={person.id} className="border-t border-zinc-200 dark:border-zinc-800">
              <td className="sticky left-0 bg-white px-3 py-2 font-medium text-zinc-900 dark:bg-zinc-900 dark:text-zinc-50">
                <span className="flex items-center gap-2">
                  {person.name}
                  <EmploymentTypeBadge type={person.employment_type} />
                </span>
              </td>
              <td className="px-3 py-2">
                {person.employment_type === "PT" ? (
                  <>
                    <select
                      value={dayLimits[person.id]?.maxDays ?? ""}
                      disabled={savingKey === `${person.id}:limit`}
                      onChange={(e) => handleLimitChange(person.id, e.target.value ? Number(e.target.value) : null)}
                      className={`rounded border px-2 py-1 text-xs font-medium ${
                        dayLimits[person.id]?.maxDays
                          ? "border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-300"
                          : "border-zinc-300 bg-white text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                      }`}
                    >
                      <option value="">照規則</option>
                      {DAY_LIMIT_OPTIONS.map((n) => (
                        <option key={n} value={n}>
                          {n} 天
                        </option>
                      ))}
                    </select>
                    {dayLimits[person.id]?.maxDays != null && dayLimits[person.id].fromWeek !== monday && (
                      <div className="mt-0.5 text-[11px] whitespace-nowrap text-zinc-500 dark:text-zinc-400">
                        沿用 {formatDateLabel(dayLimits[person.id].fromWeek)} 那週
                      </div>
                    )}
                  </>
                ) : (
                  <span className="text-zinc-400">—</span>
                )}
              </td>
              {days.map((date) => {
                const key = `${person.id}:${date}`;
                const custom = drafts.get(key) ?? times.get(key);
                const value = custom ? CUSTOM : (ranges.get(key) ?? "全天");
                const timeSelect = "rounded border border-zinc-300 bg-white px-1 py-0.5 text-xs dark:border-zinc-700 dark:bg-zinc-800";
                return (
                  <td key={date} className="px-3 py-2">
                    <select
                      value={value}
                      disabled={savingKey === key}
                      onChange={(e) => handleSelect(person.id, date, e.target.value)}
                      className={`rounded border-none px-2 py-1 text-xs font-medium ${rangeStyles[value]}`}
                    >
                      {[...AVAILABILITY_RANGES, CUSTOM].map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                    {custom && (
                      <div className="mt-1 flex items-center gap-1 whitespace-nowrap">
                        <select
                          value={custom.start ?? ""}
                          disabled={savingKey === key}
                          onChange={(e) => handleTime(person.id, date, { start: e.target.value })}
                          className={timeSelect}
                        >
                          <option value="">--</option>
                          {TIME_OPTIONS.slice(0, -1).map((t) => (
                            <option key={t} value={t}>
                              {showTime(t)}
                            </option>
                          ))}
                        </select>
                        -
                        <select
                          value={custom.end ?? ""}
                          disabled={savingKey === key}
                          onChange={(e) => handleTime(person.id, date, { end: e.target.value })}
                          className={timeSelect}
                        >
                          <option value="">--</option>
                          {TIME_OPTIONS.slice(1).map((t) => (
                            <option key={t} value={t}>
                              {showTime(t)}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    {custom?.start && custom.end && custom.start >= custom.end && (
                      <div className="mt-0.5 text-[11px] text-red-600 dark:text-red-400">結束要比開始晚</div>
                    )}
                    {filledBy.has(key) && (
                      <div className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">{filledBy.get(key)}</div>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
