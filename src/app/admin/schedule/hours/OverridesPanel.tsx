"use client";

// 臨時指定：某人某天某段時間做某個崗位，試排先放這段，其他人照規則排在旁邊（2026-12-04 Cynthia：12/8 小玉休假，預備轉正的人控出貨）
import { useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

export type Override = { id: string; date: string; pt_id: string; position_id: string; start_time: string; end_time: string };
type Person = { id: string; name: string; employment_type: string };
type Position = { id: string; name: string };

const PT_MAX_HOURS = 6;
const toMin = (t: string) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
const fmt = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const BLOCKS = [...Array.from({ length: 8 }, (_, i) => 510 + i * 30), ...Array.from({ length: 8 }, (_, i) => 810 + i * 30)];
const STARTS = BLOCKS;
const ENDS = BLOCKS.map((b) => b + 30);
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const dayLabel = (d: string) => {
  const [y, m, dd] = d.split("-").map(Number);
  return `${m}/${dd}（${WEEKDAYS[new Date(y, m - 1, dd).getDay()]}）`;
};
const addDay = (d: string, n: number) => {
  const [y, m, dd] = d.split("-").map(Number);
  const x = new Date(y, m - 1, dd + n);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
};
const weekdayOf = (d: string) => {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(y, m - 1, dd).getDay();
};
// 午休不算
const blocksOf = (start: string, end: string) => BLOCKS.filter((b) => b >= toMin(start) && b + 30 <= toMin(end));

const inputClass =
  "rounded border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50";

export function OverridesPanel({ days, people, positions, overrides }: { days: string[]; people: Person[]; positions: Position[]; overrides: Override[] }) {
  const router = useRouter();
  const [date, setDate] = useState(days[0] ?? "");
  const [ptId, setPtId] = useState("");
  const [positionId, setPositionId] = useState("");
  const [start, setStart] = useState(510 + 30);
  const [end, setEnd] = useState(750);
  // 重複到某天：每個週一到週五都加同樣的指定（2026-12-23 Cynthia：一月李睿懷每天 10:30-11:30 帶阿信做箱出貨）
  const [until, setUntil] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = (id: string) => people.find((p) => p.id === id)?.name ?? "（已刪除）";
  const posName = (id: string) => positions.find((p) => p.id === id)?.name ?? "（已刪除）";

  async function add() {
    if (!date || !ptId || !positionId) {
      setError("請選日期、人和崗位");
      return;
    }
    const blocks = blocksOf(hhmm(start), hhmm(end));
    if (blocks.length === 0) {
      setError("結束時間要晚於開始時間");
      return;
    }
    if (until && until < date) {
      setError("重複到的日期要在開始日期之後");
      return;
    }
    const dates: string[] = [];
    for (let d = date; d <= (until || date); d = addDay(d, 1)) if (!until || (weekdayOf(d) >= 1 && weekdayOf(d) <= 5)) dates.push(d);
    setBusy(true);
    setError(null);
    const supabase = createClient();
    const { data: existing, error: readError } = await supabase
      .from("hour_schedule_overrides")
      .select("date, start_time, end_time")
      .eq("pt_id", ptId)
      .gte("date", dates[0])
      .lte("date", dates[dates.length - 1]);
    if (readError) {
      setBusy(false);
      setError(`新增失敗：${readError.message}`);
      return;
    }
    const person = people.find((p) => p.id === ptId);
    const skipped: string[] = [];
    const rows = dates.filter((d) => {
      const taken = new Set((existing ?? []).filter((o) => o.date === d).flatMap((o) => blocksOf(o.start_time, o.end_time)));
      const clash = blocks.some((b) => taken.has(b));
      const tooLong = person?.employment_type !== "正職" && (taken.size + blocks.length) / 2 > PT_MAX_HOURS;
      if (clash || tooLong) skipped.push(dayLabel(d));
      return !clash && !tooLong;
    });
    if (rows.length === 0) {
      setBusy(false);
      setError(`${name(ptId)} 這段時間已經有臨時指定了，或 PT 一天會超過 ${PT_MAX_HOURS} 小時`);
      return;
    }
    const { error } = await supabase
      .from("hour_schedule_overrides")
      .insert(rows.map((d) => ({ date: d, pt_id: ptId, position_id: positionId, start_time: hhmm(start), end_time: hhmm(end) })));
    setBusy(false);
    if (error) {
      setError(`新增失敗：${error.message}`);
      return;
    }
    if (skipped.length) setError(`已新增 ${rows.length} 天；${skipped.join("、")} 這段時間已經有臨時指定了或會超過 ${PT_MAX_HOURS} 小時，沒有加`);
    router.refresh();
  }

  async function remove(id: string) {
    setBusy(true);
    setError(null);
    const { error } = await createClient().from("hour_schedule_overrides").delete().eq("id", id);
    setBusy(false);
    if (error) {
      setError(`刪除失敗：${error.message}`);
      return;
    }
    router.refresh();
  }

  // 刪掉這天和之後同一人、同崗位、同時間的指定（「重複到」加的一次刪掉）
  async function removeFollowing(o: Override) {
    if (!confirm(`刪掉 ${dayLabel(o.date)} 起 ${name(o.pt_id)} 每天 ${fmt(toMin(o.start_time))}-${fmt(toMin(o.end_time))} 的${posName(o.position_id)}指定？`)) return;
    setBusy(true);
    setError(null);
    const { error } = await createClient()
      .from("hour_schedule_overrides")
      .delete()
      .eq("pt_id", o.pt_id)
      .eq("position_id", o.position_id)
      .eq("start_time", o.start_time)
      .eq("end_time", o.end_time)
      .gte("date", o.date);
    setBusy(false);
    if (error) {
      setError(`刪除失敗：${error.message}`);
      return;
    }
    router.refresh();
  }

  return (
    <section className="mt-6 rounded border border-zinc-200 p-3 dark:border-zinc-800">
      <h2 className="font-bold text-zinc-900 dark:text-zinc-50">臨時指定</h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        有臨時狀況時（例如正職休假，要某人控出貨），在這裡指定某人某天幾點到幾點做什麼，試排會先放這段，其他人照規則排在旁邊。用完刪掉就回到自動排。
        PT 一天最多 {PT_MAX_HOURS} 小時；跨午休的時間會自動扣掉午休。填「重複到」會從選的日期到那天，每個週一到週五都加一筆（例如一月每天 10:30-11:30 李睿懷帶阿信做箱出貨）；「刪除這天起同樣的」會一次刪掉這天以後同一人、同崗位、同時間的指定。
      </p>

      {overrides.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm">
          {overrides.map((o) => {
            const hours = blocksOf(o.start_time, o.end_time).length / 2;
            return (
              <li key={o.id} className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-zinc-900 dark:text-zinc-50">{dayLabel(o.date)}</span>
                <span>{name(o.pt_id)}</span>
                <span>{posName(o.position_id)}</span>
                <span>
                  {fmt(toMin(o.start_time))}-{fmt(toMin(o.end_time))}（{hours} 小時）
                </span>
                <button
                  onClick={() => remove(o.id)}
                  disabled={busy}
                  className="rounded border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950"
                >
                  刪除
                </button>
                <button
                  onClick={() => removeFollowing(o)}
                  disabled={busy}
                  className="rounded border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950"
                >
                  刪除這天起同樣的
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select value={date} onChange={(e) => setDate(e.target.value)} aria-label="日期" className={inputClass}>
          {days.map((d) => (
            <option key={d} value={d}>
              {dayLabel(d)}
            </option>
          ))}
        </select>
        <select value={ptId} onChange={(e) => setPtId(e.target.value)} aria-label="人" className={inputClass}>
          <option value="">選人</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.employment_type === "正職" ? "（正）" : ""}
            </option>
          ))}
        </select>
        <select value={positionId} onChange={(e) => setPositionId(e.target.value)} aria-label="崗位" className={inputClass}>
          <option value="">選崗位</option>
          {positions.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select value={start} onChange={(e) => setStart(Number(e.target.value))} aria-label="開始" className={inputClass}>
          {STARTS.map((m) => (
            <option key={m} value={m}>
              {fmt(m)}
            </option>
          ))}
        </select>
        <span className="text-sm">到</span>
        <select value={end} onChange={(e) => setEnd(Number(e.target.value))} aria-label="結束" className={inputClass}>
          {ENDS.map((m) => (
            <option key={m} value={m}>
              {fmt(m)}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-sm">
          重複到
          <input type="date" value={until} min={date} onChange={(e) => setUntil(e.target.value)} aria-label="重複到" className={inputClass} />
        </label>
        <button
          onClick={add}
          disabled={busy}
          className="rounded bg-emerald-700 px-3 py-1 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
        >
          {busy ? "處理中…" : "新增"}
        </button>
      </div>
      {error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
