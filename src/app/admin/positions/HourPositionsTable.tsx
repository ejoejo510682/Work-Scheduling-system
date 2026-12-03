"use client";

// 新版排班（時數制）的崗位設定：可以做的時間、活動日和週一到週六每天的最高可安排時數。切換到新版之前，舊版自動排班不會用到這些崗位
import { useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

export type HourPosition = {
  id: string;
  name: string;
  included_in_auto_schedule: boolean;
  gender_restriction: "男" | "女" | null;
  work_windows: [string, string][];
  saturday_windows: [string, string][] | null;
  split_halves: boolean;
  min_staff: number | null;
  hours_event: number | null;
  hours_monday: number | null;
  hours_tuesday: number | null;
  hours_wednesday: number | null;
  hours_thursday: number | null;
  hours_friday: number | null;
  hours_saturday: number | null;
};

type HoursKey = "hours_event" | "hours_monday" | "hours_tuesday" | "hours_wednesday" | "hours_thursday" | "hours_friday" | "hours_saturday";
const HOURS_COLUMNS: { key: HoursKey; label: string }[] = [
  { key: "hours_event", label: "活動日" },
  { key: "hours_monday", label: "週一" },
  { key: "hours_tuesday", label: "週二" },
  { key: "hours_wednesday", label: "週三" },
  { key: "hours_thursday", label: "週四" },
  { key: "hours_friday", label: "週五" },
  { key: "hours_saturday", label: "週六" },
];

const toMinutes = (t: string) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
const pad = (t: string) => (t.length === 4 ? `0${t}` : t);
const showTime = (t: string) => t.replace(/^0/, "");

function formatWindows(windows: [string, string][]) {
  return windows.map(([s, e]) => `${showTime(s)}-${showTime(e)}`).join("、");
}

// 「9:00-12:30、13:30-17:30」→ [["09:00","12:30"],["13:30","17:30"]]；不合規則回傳錯誤訊息
function parseWindows(text: string): [string, string][] | string {
  const parts = text.split(/[、,，\s]+/).filter(Boolean);
  if (parts.length === 0) return "請填可以做的時間";
  const windows: [string, string][] = [];
  for (const part of parts) {
    const m = part.match(/^(\d{1,2}:\d{2})[-~～](\d{1,2}:\d{2})$/);
    if (!m) return `看不懂「${part}」，請用 9:00-12:30 這種格式`;
    const [start, end] = [pad(m[1]), pad(m[2])];
    const [s, e] = [toMinutes(start), toMinutes(end)];
    if (s % 30 !== 0 || e % 30 !== 0) return `「${part}」要以 30 分鐘為單位`;
    if (s >= e) return `「${part}」開始要早於結束`;
    if (s < toMinutes("08:30") || e > toMinutes("17:30")) return `「${part}」要在 8:30-17:30 之間`;
    if (s < toMinutes("13:30") && e > toMinutes("12:30")) return `「${part}」不能包含午休 12:30-13:30`;
    windows.push([start, end]);
  }
  return windows.sort((a, b) => toMinutes(a[0]) - toMinutes(b[0]));
}

const inputClass =
  "rounded border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50";

export function HourPositionsTable({ positions }: { positions: HourPosition[] }) {
  return (
    <section className="mt-10">
      <h2 className="text-base font-bold text-zinc-900 dark:text-zinc-50">新版崗位（時數制，還沒啟用）</h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        新版排班照時數排人：每個崗位設可以做的時間，跟每天最高可以安排的時數（正職也算在內），系統照排班順序排到上限為止。
        切換到新版之前，現在的自動排班不會用到這些崗位。能力等級請到「能力等級設定」填標有「（新）」的欄位。
      </p>
      <div className="mt-3 overflow-x-auto rounded border border-zinc-200 dark:border-zinc-800">
        <table className="w-full text-sm">
          <thead className="bg-zinc-100 text-left dark:bg-zinc-800">
            <tr>
              <th className="px-3 py-2">崗位</th>
              <th className="px-3 py-2">可以做的時間</th>
              <th className="px-3 py-2 whitespace-nowrap">週六可以做的時間</th>
              <th className="px-3 py-2 whitespace-nowrap">上午、下午都要有人</th>
              <th className="px-3 py-2 whitespace-nowrap">同時至少幾人</th>
              {HOURS_COLUMNS.map((c) => (
                <th key={c.key} className="px-3 py-2 whitespace-nowrap">
                  {c.label}（小時）
                </th>
              ))}
              <th className="px-3 py-2">限性別</th>
              <th className="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {positions.map((p) => (
              <HourPositionRow key={p.id} position={p} />
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
        可以做的時間用 30 分鐘為單位、在 8:30-17:30 之間、避開午休 12:30-13:30，好幾段用「、」隔開；週六留空代表跟平日一樣。
        勾「上午、下午都要有人」的崗位，時數會平均分到上午、下午兩邊（可以做的時間只有一邊的日子不分）。時數留空代表還沒設定。
        「同時至少幾人」：排班時在時數上限內盡量讓每個時段都有這麼多人一起做（例如出貨一個正職搭 PT），做不到的時段在試排頁提醒；留空代表不限。
      </p>
    </section>
  );
}

function HourPositionRow({ position }: { position: HourPosition }) {
  const router = useRouter();
  const [windowsText, setWindowsText] = useState(formatWindows(position.work_windows));
  const [saturdayText, setSaturdayText] = useState(position.saturday_windows ? formatWindows(position.saturday_windows) : "");
  const [splitHalves, setSplitHalves] = useState(position.split_halves);
  const [minStaff, setMinStaff] = useState(position.min_staff?.toString() ?? "");
  const [hours, setHours] = useState<Record<HoursKey, string>>({
    hours_event: position.hours_event?.toString() ?? "",
    hours_monday: position.hours_monday?.toString() ?? "",
    hours_tuesday: position.hours_tuesday?.toString() ?? "",
    hours_wednesday: position.hours_wednesday?.toString() ?? "",
    hours_thursday: position.hours_thursday?.toString() ?? "",
    hours_friday: position.hours_friday?.toString() ?? "",
    hours_saturday: position.hours_saturday?.toString() ?? "",
  });
  const [gender, setGender] = useState(position.gender_restriction ?? "");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function save() {
    const windows = parseWindows(windowsText);
    if (typeof windows === "string") {
      setMessage({ kind: "error", text: windows });
      return;
    }
    const saturdayWindows = saturdayText.trim() === "" ? null : parseWindows(saturdayText);
    if (typeof saturdayWindows === "string") {
      setMessage({ kind: "error", text: `週六：${saturdayWindows}` });
      return;
    }
    const minStaffValue = minStaff.trim() === "" ? null : Number(minStaff);
    if (minStaffValue !== null && (!Number.isInteger(minStaffValue) || minStaffValue < 1 || minStaffValue > 10)) {
      setMessage({ kind: "error", text: "同時至少幾人要是 1～10 的整數，或留空" });
      return;
    }
    const patch: Record<string, unknown> = {
      work_windows: windows,
      saturday_windows: saturdayWindows,
      split_halves: splitHalves,
      min_staff: minStaffValue,
      gender_restriction: gender || null,
    };
    for (const c of HOURS_COLUMNS) {
      const raw = hours[c.key].trim();
      if (raw === "") {
        patch[c.key] = null;
        continue;
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || (n * 2) % 1 !== 0) {
        setMessage({ kind: "error", text: `${c.label}的時數要是 0 以上、以 0.5 小時為單位` });
        return;
      }
      patch[c.key] = n;
    }
    setSaving(true);
    setMessage(null);
    const { error } = await createClient().from("positions").update(patch).eq("id", position.id);
    setSaving(false);
    if (error) {
      setMessage({ kind: "error", text: `儲存失敗：${error.message}` });
      return;
    }
    setWindowsText(formatWindows(windows));
    setSaturdayText(saturdayWindows ? formatWindows(saturdayWindows) : "");
    setMessage({ kind: "ok", text: "已儲存" });
    router.refresh();
  }

  return (
    <tr className="border-t border-zinc-200 align-top dark:border-zinc-800">
      <td className="px-3 py-2 font-medium whitespace-nowrap text-zinc-900 dark:text-zinc-50">
        {position.name}
        {!position.included_in_auto_schedule && <span className="ml-1 text-xs font-normal text-violet-600 dark:text-violet-400">任務</span>}
      </td>
      <td className="px-3 py-2">
        <input
          value={windowsText}
          onChange={(e) => setWindowsText(e.target.value)}
          aria-label={`${position.name}可以做的時間`}
          className={`${inputClass} w-56`}
        />
      </td>
      <td className="px-3 py-2">
        <input
          value={saturdayText}
          onChange={(e) => setSaturdayText(e.target.value)}
          placeholder="跟平日一樣"
          aria-label={`${position.name}週六可以做的時間`}
          className={`${inputClass} w-56`}
        />
      </td>
      <td className="px-3 py-2 text-center">
        <input
          type="checkbox"
          checked={splitHalves}
          onChange={(e) => setSplitHalves(e.target.checked)}
          aria-label={`${position.name}上午、下午都要有人`}
        />
      </td>
      <td className="px-3 py-2">
        <input
          type="number"
          min={1}
          max={10}
          step={1}
          inputMode="numeric"
          value={minStaff}
          onChange={(e) => setMinStaff(e.target.value)}
          placeholder="不限"
          aria-label={`${position.name}同時至少幾人`}
          className={`${inputClass} w-20`}
        />
      </td>
      {HOURS_COLUMNS.map((c) => (
        <td key={c.key} className="px-3 py-2">
          <input
            type="number"
            min={0}
            step={0.5}
            inputMode="decimal"
            value={hours[c.key]}
            onChange={(e) => setHours({ ...hours, [c.key]: e.target.value })}
            aria-label={`${position.name}${c.label}最高時數`}
            className={`${inputClass} w-20`}
          />
        </td>
      ))}
      <td className="px-3 py-2">
        <select value={gender} onChange={(e) => setGender(e.target.value)} aria-label={`${position.name}限性別`} className={inputClass}>
          <option value="">不限</option>
          <option value="男">男</option>
          <option value="女">女</option>
        </select>
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        <button
          onClick={save}
          disabled={saving}
          className="rounded bg-emerald-700 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
        >
          {saving ? "儲存中…" : "儲存"}
        </button>
        {message && (
          <p className={`mt-1 text-xs ${message.kind === "ok" ? "text-emerald-700 dark:text-emerald-400" : "text-red-600 dark:text-red-400"}`}>
            {message.text}
          </p>
        )}
      </td>
    </tr>
  );
}
