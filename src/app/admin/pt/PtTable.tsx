"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import {
  EMPLOYMENT_TYPES,
  GENDERS,
  WORK_GROUPS,
  type EmploymentType,
  type Gender,
  type SaturdayGroup,
  type WorkGroup,
} from "@/lib/constants";
import { EmploymentTypeBadge } from "@/components/admin/EmploymentTypeBadge";

type Pt = {
  id: string;
  name: string;
  is_active: boolean;
  employment_type: EmploymentType;
  primary_group: WorkGroup;
  gender: Gender;
  can_work_saturday: boolean;
  saturday_group: SaturdayGroup | null;
  auto_schedule_weekdays: boolean;
  is_weekday_printer: boolean;
  shipping_support_position_id: string | null;
  skip_priority_shipping_support: boolean;
  schedule_order: ScheduleOrder;
  main_position_ids: string[];
  weekly_max_hours: number;
  learning_days_per_week: number | null;
  learning_hours: number | null;
  shipping_lead: boolean;
  daily_min_hours: number | null;
  daily_max_hours: number | null;
  learn_position_id: string | null;
  learn_from: string | null;
  learn_to: string | null;
  learn_half: "上午" | "下午" | null;
};

type ScheduleOrder = "優先" | "一般" | "最後";
const SCHEDULE_ORDERS: { value: ScheduleOrder; label: string }[] = [
  { value: "優先", label: "優先" },
  { value: "一般", label: "一般" },
  { value: "最後", label: "最後才排" },
];
const orderSelectStyles: Record<ScheduleOrder, string> = {
  優先: "border-emerald-400 dark:border-emerald-700",
  一般: "",
  最後: "border-red-400 dark:border-red-700",
};

type PtPatch = Partial<Omit<Pt, "id" | "name">>;

// 「週六」一欄同時管 can_work_saturday 跟 saturday_group：PT 要分「多」「少」組（畫面上叫 B組、A組），正職只分輪不輪
type SaturdayChoice = "多" | "少" | "輪流" | "不排";

function saturdayChoiceOf(pt: Pick<Pt, "employment_type" | "can_work_saturday" | "saturday_group">) {
  if (!pt.can_work_saturday) return "不排";
  if (pt.employment_type === "正職") return "輪流";
  return pt.saturday_group ?? "";
}

function saturdayPatch(choice: SaturdayChoice): PtPatch {
  if (choice === "不排") return { can_work_saturday: false, saturday_group: null };
  if (choice === "輪流") return { can_work_saturday: true, saturday_group: null };
  return { can_work_saturday: true, saturday_group: choice };
}

function saturdayOptions(type: EmploymentType): { value: SaturdayChoice; label: string }[] {
  return type === "正職"
    ? [
        { value: "輪流", label: "輪流上週六" },
        { value: "不排", label: "不排週六" },
      ]
    : [
        { value: "多", label: "B組" },
        { value: "少", label: "A組" },
        { value: "不排", label: "不排週六" },
      ];
}

// 主要崗位最多兩個、一樣優先：第一個清掉時第二個往前補
function mainPositionsAfter(current: string[], index: number, value: string) {
  const next = [...current];
  next[index] = value;
  return next.filter(Boolean);
}

const typeSelectStyles: Record<EmploymentType, string> = {
  PT: "bg-sky-100 text-sky-700 dark:bg-sky-900 dark:text-sky-300",
  正職: "bg-violet-100 text-violet-700 dark:bg-violet-900 dark:text-violet-300",
};

const selectClass =
  "rounded border border-zinc-300 bg-white px-2 py-1 text-xs text-zinc-900 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50";

export function PtTable({
  initialPt,
  shippingPositions,
  hourPositions,
}: {
  initialPt: Pt[];
  shippingPositions: { id: string; name: string }[];
  hourPositions: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [employmentType, setEmploymentType] = useState<EmploymentType>("PT");
  const [gender, setGender] = useState<Gender | null>(null);
  const [primaryGroup, setPrimaryGroup] = useState<WorkGroup>("出貨組");
  const [saturday, setSaturday] = useState<SaturdayChoice>("少");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    if (!gender) {
      setError("請選擇性別");
      return;
    }
    setSaving(true);
    setError(null);

    const supabase = createClient();
    const { error } = await supabase.from("pt_staff").insert({
      name: name.trim(),
      employment_type: employmentType,
      gender,
      primary_group: primaryGroup,
      ...saturdayPatch(saturday),
    });

    if (error) {
      setError(error.message);
      setSaving(false);
      return;
    }

    setName("");
    setEmploymentType("PT");
    setGender(null);
    setPrimaryGroup("出貨組");
    setSaturday("少");
    setSaving(false);
    router.refresh();
  }

  function changeNewEmploymentType(type: EmploymentType) {
    setEmploymentType(type);
    setSaturday(type === "正職" ? "不排" : "少");
  }

  async function toggleActive(pt: Pt) {
    const supabase = createClient();
    await supabase.from("pt_staff").update({ is_active: !pt.is_active }).eq("id", pt.id);
    router.refresh();
  }

  function startEditing(pt: Pt) {
    setEditingId(pt.id);
    setEditingName(pt.name);
    setRenameError(null);
  }

  async function saveRename(pt: Pt) {
    const trimmed = editingName.trim();
    if (!trimmed || trimmed === pt.name) {
      setEditingId(null);
      return;
    }
    setSaving(true);
    setRenameError(null);
    const supabase = createClient();

    const { error: renameError } = await supabase
      .from("pt_staff")
      .update({ name: trimmed })
      .eq("id", pt.id);

    setSaving(false);
    if (renameError) {
      setRenameError(renameError.message);
      return;
    }

    setEditingId(null);
    router.refresh();
  }

  async function updatePt(pt: Pt, patch: PtPatch) {
    setSavingId(pt.id);
    const supabase = createClient();
    const { error } = await supabase.from("pt_staff").update(patch).eq("id", pt.id);
    setSavingId(null);
    if (error) {
      alert(`更新失敗：${error.message}`);
      return;
    }
    router.refresh();
  }

  function changeEmploymentType(pt: Pt, type: EmploymentType) {
    // 換身份別時，只屬於另一種身份的設定一起清掉，避免留下看不到的舊值
    const patch: PtPatch =
      type === "正職"
        ? { employment_type: type, saturday_group: null }
        : { employment_type: type, is_weekday_printer: false, saturday_group: pt.can_work_saturday ? "少" : null };
    updatePt(pt, patch);
  }

  return (
    <div className="mt-6 space-y-8">
      <div className="overflow-x-auto rounded border border-zinc-200 dark:border-zinc-800">
        <table className="w-full text-sm">
          <thead className="bg-zinc-100 text-left dark:bg-zinc-800">
            <tr>
              <th className="px-3 py-2">姓名</th>
              <th className="px-3 py-2">身份別</th>
              <th className="px-3 py-2">主要組別</th>
              <th className="px-3 py-2">性別</th>
              <th className="px-3 py-2">週六</th>
              <th className="px-3 py-2">排班順序</th>
              <th className="px-3 py-2 whitespace-nowrap">主要崗位（新版）</th>
              <th className="px-3 py-2 whitespace-nowrap">每週最多時數（新版）</th>
              <th className="px-3 py-2 whitespace-nowrap">新人學習（新版）</th>
              <th className="px-3 py-2 whitespace-nowrap">出貨帶班（新版）</th>
              <th className="px-3 py-2 whitespace-nowrap">每天時數（新版）</th>
              <th className="px-3 py-2 whitespace-nowrap">正職學新崗位（新版）</th>
              <th className="px-3 py-2">平日自動排班</th>
              <th className="px-3 py-2">平日正職印單</th>
              <th className="px-3 py-2">出貨優先日不支援出貨</th>
              <th className="px-3 py-2">支援出貨只排</th>
              <th className="px-3 py-2">狀態</th>
            </tr>
          </thead>
          <tbody>
            {initialPt.map((pt) => {
              const busy = savingId === pt.id;
              const saturdayValue = saturdayChoiceOf(pt);
              return (
                <tr key={pt.id} className="border-t border-zinc-200 dark:border-zinc-800">
                  <td className="px-3 py-2 font-medium text-zinc-900 dark:text-zinc-50">
                    {editingId === pt.id ? (
                      <div className="flex items-center gap-2">
                        <input
                          autoFocus
                          value={editingName}
                          onChange={(e) => setEditingName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") saveRename(pt);
                            if (e.key === "Escape") setEditingId(null);
                          }}
                          className="w-32 rounded border border-zinc-300 px-2 py-1 text-sm font-normal text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50"
                        />
                        <button
                          onClick={() => saveRename(pt)}
                          disabled={saving}
                          className="text-xs font-medium text-emerald-700 hover:text-emerald-900 disabled:opacity-50 dark:text-emerald-400"
                        >
                          儲存
                        </button>
                        <button
                          onClick={() => setEditingId(null)}
                          disabled={saving}
                          className="text-xs text-zinc-500 hover:text-zinc-700 disabled:opacity-50 dark:hover:text-zinc-300"
                        >
                          取消
                        </button>
                        {renameError && <p className="text-xs text-red-600 dark:text-red-400">{renameError}</p>}
                      </div>
                    ) : (
                      <span className="flex items-center gap-2 whitespace-nowrap">
                        {pt.name}
                        <EmploymentTypeBadge type={pt.employment_type} />
                        <button
                          onClick={() => startEditing(pt)}
                          className="text-xs font-normal text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                        >
                          編輯
                        </button>
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <select
                      value={pt.employment_type}
                      disabled={busy}
                      onChange={(e) => changeEmploymentType(pt, e.target.value as EmploymentType)}
                      className={`rounded border-none px-2 py-1 text-xs font-medium ${typeSelectStyles[pt.employment_type]}`}
                    >
                      {EMPLOYMENT_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <select
                      value={pt.primary_group}
                      disabled={busy}
                      onChange={(e) => updatePt(pt, { primary_group: e.target.value as WorkGroup })}
                      className={selectClass}
                    >
                      {WORK_GROUPS.map((g) => (
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <select
                      value={pt.gender}
                      disabled={busy}
                      onChange={(e) => updatePt(pt, { gender: e.target.value as Gender })}
                      className={selectClass}
                    >
                      {GENDERS.map((g) => (
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <select
                      value={saturdayValue}
                      disabled={busy}
                      onChange={(e) => updatePt(pt, saturdayPatch(e.target.value as SaturdayChoice))}
                      className={`${selectClass} ${saturdayValue === "" && pt.is_active ? "border-red-400 dark:border-red-700" : ""}`}
                    >
                      {saturdayValue === "" && (
                        <option value="" disabled>
                          請選組別
                        </option>
                      )}
                      {saturdayOptions(pt.employment_type).map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    {pt.employment_type === "PT" ? (
                      <select
                        value={pt.schedule_order}
                        disabled={busy}
                        onChange={(e) => updatePt(pt, { schedule_order: e.target.value as ScheduleOrder })}
                        className={`${selectClass} ${orderSelectStyles[pt.schedule_order]}`}
                      >
                        {SCHEDULE_ORDERS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex gap-1">
                      {[0, 1].map((i) => (
                        <select
                          key={i}
                          value={pt.main_position_ids[i] ?? ""}
                          disabled={busy || (i === 1 && !pt.main_position_ids[0])}
                          onChange={(e) => updatePt(pt, { main_position_ids: mainPositionsAfter(pt.main_position_ids, i, e.target.value) })}
                          aria-label={`${pt.name}主要崗位${i + 1}`}
                          className={selectClass}
                        >
                          <option value="">{i === 0 ? "未設定" : "—"}</option>
                          {hourPositions
                            .filter((p) => p.id === pt.main_position_ids[i] || !pt.main_position_ids.includes(p.id))
                            .map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                              </option>
                            ))}
                        </select>
                      ))}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    {pt.employment_type === "PT" ? (
                      <input
                        key={pt.weekly_max_hours}
                        type="number"
                        min={1}
                        step={0.5}
                        inputMode="decimal"
                        defaultValue={pt.weekly_max_hours}
                        disabled={busy}
                        onBlur={(e) => {
                          const hours = Number(e.target.value);
                          if (hours === Number(pt.weekly_max_hours)) return;
                          if (!Number.isFinite(hours) || hours <= 0 || (hours * 2) % 1 !== 0) {
                            alert("每週最多時數要大於 0、以 0.5 小時為單位");
                            e.target.value = String(pt.weekly_max_hours);
                            return;
                          }
                          updatePt(pt, { weekly_max_hours: hours });
                        }}
                        aria-label={`${pt.name}每週最多時數`}
                        className={`${selectClass} w-16`}
                      />
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {pt.employment_type === "PT" ? (
                      <div className="flex items-center gap-1 whitespace-nowrap">
                        <select
                          value={pt.learning_days_per_week ?? ""}
                          disabled={busy}
                          onChange={(e) =>
                            updatePt(
                              pt,
                              e.target.value
                                ? { learning_days_per_week: Number(e.target.value), learning_hours: pt.learning_hours ?? 1 }
                                : { learning_days_per_week: null, learning_hours: null },
                            )
                          }
                          aria-label={`${pt.name}新人每週學習天數`}
                          className={selectClass}
                        >
                          <option value="">不是新人</option>
                          {[1, 2, 3, 4, 5].map((n) => (
                            <option key={n} value={n}>
                              每週 {n} 天
                            </option>
                          ))}
                        </select>
                        {pt.learning_days_per_week && (
                          <>
                            <span className="text-zinc-500">每次</span>
                            <input
                              key={pt.learning_hours ?? ""}
                              type="number"
                              min={0.5}
                              max={6}
                              step={0.5}
                              inputMode="decimal"
                              defaultValue={pt.learning_hours ?? 1}
                              disabled={busy}
                              onBlur={(e) => {
                                const hours = Number(e.target.value);
                                if (hours === Number(pt.learning_hours)) return;
                                if (!Number.isFinite(hours) || hours <= 0 || hours > 6 || (hours * 2) % 1 !== 0) {
                                  alert("每次學習時數要在 0.5～6 小時之間、以 0.5 小時為單位");
                                  e.target.value = String(pt.learning_hours ?? 1);
                                  return;
                                }
                                updatePt(pt, { learning_hours: hours });
                              }}
                              aria-label={`${pt.name}新人每次學習時數`}
                              className={`${selectClass} w-16`}
                            />
                            <span className="text-zinc-500">小時</span>
                          </>
                        )}
                      </div>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      checked={pt.shipping_lead}
                      disabled={busy}
                      onChange={() => updatePt(pt, { shipping_lead: !pt.shipping_lead })}
                      aria-label={`${pt.name}出貨帶班`}
                    />
                  </td>
                  <td className="px-3 py-2">
                    {pt.employment_type === "PT" ? (
                      <div className="flex items-center gap-1 whitespace-nowrap">
                        <span className="text-zinc-500">最少</span>
                        <input
                          key={pt.daily_min_hours ?? ""}
                          type="number"
                          min={3}
                          max={8}
                          step={0.5}
                          inputMode="decimal"
                          defaultValue={pt.daily_min_hours ?? ""}
                          placeholder="3"
                          disabled={busy}
                          onBlur={(e) => {
                            const raw = e.target.value.trim();
                            const hours = raw === "" ? null : Number(raw);
                            if (hours === (pt.daily_min_hours == null ? null : Number(pt.daily_min_hours))) return;
                            if (hours !== null && (!Number.isFinite(hours) || hours < 3 || hours > 8 || (hours * 2) % 1 !== 0)) {
                              alert("每天時數要在 3～8 小時之間、以 0.5 小時為單位；空白＝照一般 PT");
                              e.target.value = pt.daily_min_hours == null ? "" : String(pt.daily_min_hours);
                              return;
                            }
                            updatePt(pt, { daily_min_hours: hours });
                          }}
                          aria-label={`${pt.name}每天最少時數`}
                          className={`${selectClass} w-14`}
                        />
                        <span className="text-zinc-500">最多</span>
                        <input
                          key={pt.daily_max_hours ?? ""}
                          type="number"
                          min={3}
                          max={8}
                          step={0.5}
                          inputMode="decimal"
                          defaultValue={pt.daily_max_hours ?? ""}
                          placeholder="6"
                          disabled={busy}
                          onBlur={(e) => {
                            const raw = e.target.value.trim();
                            const hours = raw === "" ? null : Number(raw);
                            if (hours === (pt.daily_max_hours == null ? null : Number(pt.daily_max_hours))) return;
                            if (hours !== null && (!Number.isFinite(hours) || hours < 3 || hours > 8 || (hours * 2) % 1 !== 0)) {
                              alert("每天時數要在 3～8 小時之間、以 0.5 小時為單位；空白＝照一般 PT");
                              e.target.value = pt.daily_max_hours == null ? "" : String(pt.daily_max_hours);
                              return;
                            }
                            updatePt(pt, { daily_max_hours: hours });
                          }}
                          aria-label={`${pt.name}每天最多時數`}
                          className={`${selectClass} w-14`}
                        />
                      </div>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {pt.employment_type === "正職" ? (
                      <div className="flex items-center gap-1 whitespace-nowrap">
                        <select
                          value={pt.learn_position_id ?? ""}
                          disabled={busy}
                          onChange={(e) =>
                            updatePt(
                              pt,
                              e.target.value ? { learn_position_id: e.target.value } : { learn_position_id: null, learn_from: null, learn_to: null, learn_half: null },
                            )
                          }
                          aria-label={`${pt.name}學新崗位`}
                          className={selectClass}
                        >
                          <option value="">不用</option>
                          {hourPositions.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                        {pt.learn_position_id && (
                          <>
                            <input
                              type="date"
                              value={pt.learn_from ?? ""}
                              disabled={busy}
                              onChange={(e) => updatePt(pt, { learn_from: e.target.value || null })}
                              aria-label={`${pt.name}學新崗位開始日`}
                              className={selectClass}
                            />
                            <span className="text-zinc-500">～</span>
                            <input
                              type="date"
                              value={pt.learn_to ?? ""}
                              disabled={busy}
                              onChange={(e) => updatePt(pt, { learn_to: e.target.value || null })}
                              aria-label={`${pt.name}學新崗位結束日`}
                              className={selectClass}
                            />
                            <select
                              value={pt.learn_half ?? "上午"}
                              disabled={busy}
                              onChange={(e) => updatePt(pt, { learn_half: e.target.value as "上午" | "下午" })}
                              aria-label={`${pt.name}學新崗位時段`}
                              className={selectClass}
                            >
                              <option value="上午">上午學</option>
                              <option value="下午">下午學</option>
                            </select>
                          </>
                        )}
                      </div>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      checked={pt.auto_schedule_weekdays}
                      disabled={busy}
                      onChange={() => updatePt(pt, { auto_schedule_weekdays: !pt.auto_schedule_weekdays })}
                      aria-label={`${pt.name}平日自動排班`}
                    />
                  </td>
                  <td className="px-3 py-2">
                    {pt.employment_type === "正職" ? (
                      <input
                        type="checkbox"
                        checked={pt.is_weekday_printer}
                        disabled={busy}
                        onChange={() => updatePt(pt, { is_weekday_printer: !pt.is_weekday_printer })}
                        aria-label={`${pt.name}平日正職印單`}
                      />
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {pt.primary_group === "進貨組" ? (
                      <input
                        type="checkbox"
                        checked={pt.skip_priority_shipping_support}
                        disabled={busy}
                        onChange={() => updatePt(pt, { skip_priority_shipping_support: !pt.skip_priority_shipping_support })}
                        aria-label={`${pt.name}出貨優先日不支援出貨`}
                      />
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {pt.primary_group === "進貨組" ? (
                      <select
                        value={pt.shipping_support_position_id ?? ""}
                        disabled={busy || pt.skip_priority_shipping_support}
                        onChange={(e) => updatePt(pt, { shipping_support_position_id: e.target.value || null })}
                        className={selectClass}
                      >
                        <option value="">不限</option>
                        {shippingPositions.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <button
                      onClick={() => toggleActive(pt)}
                      className={`rounded px-2 py-1 text-xs font-medium ${
                        pt.is_active
                          ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-300"
                          : "bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-400"
                      }`}
                    >
                      {pt.is_active ? "在職" : "已停用"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <dl className="max-w-3xl space-y-1 rounded border border-zinc-200 p-4 text-xs text-zinc-600 dark:border-zinc-800 dark:text-zinc-400">
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">主要組別：</dt>
          <dd className="inline">
            自動排班先用同組的人；出貨組只有出貨優先日才找進貨組支援，進貨組以半天為單位，只支援上午的出貨。
          </dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">性別：</dt>
          <dd className="inline">崗位管理裡設了性別限制的崗位（例如出箱貨限男），只會排符合的人。</dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">週六：</dt>
          <dd className="inline">
            週六排 3 人：1 位正職＋2 位 PT（B組 1 位、A組 1 位，B組是三級崗位多的人），組內離上次上週六最久的人先排。
          </dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">排班順序：</dt>
          <dd className="inline">
            挑人時「優先」的先排、「最後才排」的最後排；人多要砍班時「最後才排」的先休，缺人時還是會排他。同一組裡，排序後面的人時數（半天數）不會比前面的人多；前面的人不會做那些崗位、換了會缺人時照排，週排班表會提醒。每週最多幾天在「可上班範圍登記」設定。
          </dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">新人學習（新版）：</dt>
          <dd className="inline">
            新人在能力等級把要學的新版崗位設二級，這裡選每週學幾天、每次學幾小時。新版排班在學習日把他排在當天做這個崗位的三級老手旁邊，同一段時間跟著做；學習時數另外加在崗位上限上面，不會佔掉崗位的時數。新人只排學習和本週任務（例如處理批發訂單），不排一般的班；排不滿天數時試排頁會提醒。
          </dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">出貨帶班（新版）：</dt>
          <dd className="inline">
            出貨每個有人做的時段，至少要有一位勾了的人在做。都沒人勾時照舊：正職或 B組 PT 都算。
          </dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">每天時數（新版）：</dt>
          <dd className="inline">
            PT 單獨設每天最少、最多幾小時（空白＝一般 PT 3～6 小時）。最多超過 6 小時的人，一天裡可以回到做過的崗位一次（例如上午出貨、下午箱出貨、再回出貨），也不會在「時數平均」時把班讓給別人；排不到最少時數時照一般 3 小時起排。
          </dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">正職學新崗位（新版）：</dt>
          <dd className="inline">
            選崗位、期間和上午或下午學，期間每個平日排半天學（上午學時 8:30 印訂單照常自己印），學習時數另外加在崗位上限上面，原本做的人照做。只排選的那半天：那半天出貨沒有別的「出貨帶班」的人（或無包裝沒人接）就那天不學、照常排班，試排頁會提醒。週六、補休日、出貨優先日不排學習。
          </dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">平日自動排班：</dt>
          <dd className="inline">沒勾的人週一～週五系統不會自動排（例如內勤），週六照常。</dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">平日正職印單：</dt>
          <dd className="inline">週一和正職第三天由這位正職印訂單。</dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">出貨優先日不支援出貨：</dt>
          <dd className="inline">進貨組的人勾了以後，出貨優先日不會被排去支援出貨，整天做進貨（週六不受影響）。</dd>
        </div>
        <div>
          <dt className="inline font-medium text-zinc-900 dark:text-zinc-50">支援出貨只排：</dt>
          <dd className="inline">進貨組的人支援出貨時只排這個崗位（例如連陳軒只排撿貨），不限就照能力排。</dd>
        </div>
      </dl>

      <form
        onSubmit={handleAdd}
        className="max-w-sm space-y-3 rounded border border-zinc-200 p-4 dark:border-zinc-800"
      >
        <h2 className="font-medium text-zinc-900 dark:text-zinc-50">新增人員</h2>
        <div>
          <label className="mb-1 block text-sm text-zinc-700 dark:text-zinc-300">姓名</label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="姓名"
            className="w-full rounded border border-zinc-300 px-3 py-1.5 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50"
          />
        </div>
        <div>
          <label className="mb-1 block text-sm text-zinc-700 dark:text-zinc-300">身份別</label>
          <div className="flex gap-3">
            {EMPLOYMENT_TYPES.map((t) => (
              <label key={t} className="flex items-center gap-1 text-sm text-zinc-700 dark:text-zinc-300">
                <input
                  type="radio"
                  name="employment_type"
                  checked={employmentType === t}
                  onChange={() => changeNewEmploymentType(t)}
                />
                {t}
              </label>
            ))}
          </div>
        </div>
        <div>
          <label className="mb-1 block text-sm text-zinc-700 dark:text-zinc-300">性別</label>
          <div className="flex gap-3">
            {GENDERS.map((g) => (
              <label key={g} className="flex items-center gap-1 text-sm text-zinc-700 dark:text-zinc-300">
                <input type="radio" name="gender" checked={gender === g} onChange={() => setGender(g)} />
                {g}
              </label>
            ))}
          </div>
        </div>
        <div>
          <label className="mb-1 block text-sm text-zinc-700 dark:text-zinc-300">主要組別</label>
          <div className="flex gap-3">
            {WORK_GROUPS.map((g) => (
              <label key={g} className="flex items-center gap-1 text-sm text-zinc-700 dark:text-zinc-300">
                <input
                  type="radio"
                  name="primary_group"
                  checked={primaryGroup === g}
                  onChange={() => setPrimaryGroup(g)}
                />
                {g}
              </label>
            ))}
          </div>
        </div>
        <div>
          <label className="mb-1 block text-sm text-zinc-700 dark:text-zinc-300">週六</label>
          <select
            value={saturday}
            onChange={(e) => setSaturday(e.target.value as SaturdayChoice)}
            className="rounded border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50"
          >
            {saturdayOptions(employmentType).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <button
          type="submit"
          disabled={saving}
          className="rounded bg-zinc-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
        >
          {saving ? "新增中…" : "新增人員"}
        </button>
      </form>
    </div>
  );
}
