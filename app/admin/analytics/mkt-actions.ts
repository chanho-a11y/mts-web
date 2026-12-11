"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth-guard";
import { createClient } from "@/lib/supabase/server";
import { collectAll } from "@/lib/mkt-collect";
import { METRICS, mondayKST } from "@/lib/mkt-rules";

// D-186: 마케팅 탭의 수집과 직접 입력. 모든 액션은 첫 줄에서 requireAdmin()(Server Action 은 layout 가드를 거치지 않는다).

export async function syncMarketingAction(formData: FormData) {
  await requireAdmin();
  const n = Math.min(26, Math.max(1, Number(formData.get("weeks")) || 4));
  const r = await collectAll(n);
  if (r.errors.length) console.error("[mkt-sync] manual", r.errors);
  revalidatePath("/admin/analytics");
}

/** 직접 입력: 한 채널의 한 주 값. 빈 칸은 저장하지 않는다. 자동 수집 값보다 표시 우선순위가 낮다. */
export async function saveManualMetricAction(formData: FormData) {
  await requireAdmin();
  const channel = String(formData.get("channel") || "");
  const week = String(formData.get("week") || "");
  const defs = METRICS[channel];
  if (!defs || channel === "lead") throw new Error("직접 입력할 수 없는 채널");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || mondayKST(week) !== week) throw new Error("주는 월요일 날짜로 입력");
  const metrics: Record<string, number> = {};
  for (const [k, m] of Object.entries(defs)) {
    if (m.agg === "r") continue;
    const raw = String(formData.get(`m_${k}`) ?? "").replace(/,/g, "").trim();
    if (raw === "") continue;
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new Error(`${m.label} 값이 숫자가 아님`);
    metrics[k] = v;
  }
  const supabase = createClient(); // 관리자 세션, RLS 로 한 번 더 막힌다
  const { error } = await supabase.from("mkt_metric").upsert(
    { channel, scope: "week", week, ref: "", metrics, src: "manual", note: String(formData.get("note") || "").slice(0, 200) || null, updated_at: new Date().toISOString() },
    { onConflict: "channel,scope,week,ref,src" },
  );
  if (error) throw new Error(error.message);
  revalidatePath("/admin/analytics");
}
