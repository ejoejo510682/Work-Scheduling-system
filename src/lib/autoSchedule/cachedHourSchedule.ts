import { createHash } from "node:crypto";
import { unstable_cache } from "next/cache";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { addDays } from "@/lib/date";
import { generateHourSchedule } from "./hourSchedule";
import { loadHourScheduleInput } from "./loadHourInput";

// 試排一週要算 30 秒以上（2026-12-10 Cynthia：按下一週等了 40 秒）。設定沒改就用上次算好的；
// 用全部設定和程式版本當 key，任何一項改了就重算，不會看到舊結果
const CODE_VERSION = process.env.VERCEL_GIT_COMMIT_SHA ?? `dev-${Date.now()}`;

export function cachedHourSchedule(input: Awaited<ReturnType<typeof loadHourScheduleInput>>) {
  const key = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return unstable_cache(async () => generateHourSchedule(input), ["hour-schedule", CODE_VERSION, key], { revalidate: 14 * 86400 })();
}

// 看完這週通常會按下一週，先在背景算好放著
export async function warmHourSchedule(monday: string) {
  const input = await loadHourScheduleInput(createServiceRoleClient(), addDays(monday, 7));
  await cachedHourSchedule(input);
}
