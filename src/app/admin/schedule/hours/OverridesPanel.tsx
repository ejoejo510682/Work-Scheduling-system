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
    const sameDay = overrides.filter((o) => o.date === date && o.pt_id === ptId);
    const taken = new Set(sameDay.flatMap((o) => blocksOf(o.start_time, o.end_time)));
    if (blocks.some((b) => taken.has(b))) {
      setError(`${name(ptId)} 這天這段時間已經有臨時指定了`);
      return;
    }
    const person = people.find((p) => p.id === ptId);
    if (person?.employment_type !== "正職" && (taken.size + blocks.length) / 2 > PT_MAX_HOURS) {
      setError(`PT 一天最多 ${PT_MAX_HOURS} 小時，${name(ptId)} 這天加起來會是 ${(taken.size + blocks.length) / 2} 小時`);
      return;
    }
    setBusy(true);
    setError(null);
    const { error } = await createClient()
      .from("hour_schedule_overrides")
      .insert({ date, pt_id: ptId, position_id: positionId, start_time: hhmm(start), end_time: hhmm(end) });
    setBusy(false);
    if (error) {
      setError(`新增失敗：${error.message}`);
      return;
    }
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

  return (
    <section className="mt-6 rounded border border-zinc-200 p-3 dark:border-zinc-800">
      <h2 className="font-bold text-zinc-900 dark:text-zinc-50">臨時指定</h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        有臨時狀況時（例如正職休假，要某人控出貨），在這裡指定某人某天幾點到幾點做什麼，試排會先放這段，其他人照規則排在旁邊。用完刪掉就回到自動排。
        PT 一天最多 {PT_MAX_HOURS} 小時；跨午休的時間會自動扣掉午休。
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
