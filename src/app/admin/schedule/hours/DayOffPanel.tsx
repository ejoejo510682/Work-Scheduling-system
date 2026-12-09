"use client";

// 週六上班的正職這週補休哪天：不指定就照系統挑（時數最少的平日），指定了就只休那天（2026-12-09 Cynthia：12/14 那週王瀞玉改休 12/15）
import { useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

export type DayOff = { id: string; date: string; pt_id: string };

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const dayLabel = (d: string) => {
  const [y, m, dd] = d.split("-").map(Number);
  return `${m}/${dd}（${WEEKDAYS[new Date(y, m - 1, dd).getDay()]}）`;
};

const inputClass =
  "rounded border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50";

export function DayOffPanel({
  weekdays,
  person,
  offDate,
  chosen,
}: {
  weekdays: string[];
  person: { id: string; name: string };
  offDate: string | null;
  chosen: DayOff[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const manual = chosen.find((x) => x.pt_id === person.id && weekdays.includes(x.date))?.date ?? "";

  async function choose(date: string) {
    setBusy(true);
    setError(null);
    const supabase = createClient();
    const { error: delError } = await supabase
      .from("hour_schedule_day_offs")
      .delete()
      .eq("pt_id", person.id)
      .gte("date", weekdays[0])
      .lte("date", weekdays[weekdays.length - 1]);
    const { error: addError } = delError || !date ? { error: null } : await supabase.from("hour_schedule_day_offs").insert({ pt_id: person.id, date });
    setBusy(false);
    const failed = delError ?? addError;
    if (failed) {
      setError(`儲存失敗：${failed.message}`);
      return;
    }
    router.refresh();
  }

  return (
    <section className="mt-6 rounded border border-zinc-200 p-3 dark:border-zinc-800">
      <h2 className="font-bold text-zinc-900 dark:text-zinc-50">週六上班正職的補休日</h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        這週輪到 <span className="font-medium text-zinc-900 dark:text-zinc-50">{person.name}</span> 週六上班
        {offDate ? `，目前補休 ${dayLabel(offDate)}` : "，這週沒有補休"}。
        選「自動」由系統挑要做的時數最少的平日；選某一天就只休那天（不用另外登記休假，登記休假會變成休兩天，PT 時數變多）。
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select value={manual} onChange={(e) => choose(e.target.value)} disabled={busy} aria-label="補休日" className={inputClass}>
          <option value="">自動</option>
          {weekdays.map((d) => (
            <option key={d} value={d}>
              {dayLabel(d)}
            </option>
          ))}
        </select>
        {busy && <span className="text-sm text-zinc-500">儲存中，重新試排要等一下…</span>}
      </div>
      {error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
