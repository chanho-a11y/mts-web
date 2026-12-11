"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth-guard";
import { createClient } from "@/lib/supabase/server";

// D-186 P4: 보고 확인, 코멘트, 개선점 → 실행 항목. 모든 액션 첫 줄 requireAdmin(), 쓰기는 관리자 세션(RLS 2차 방어).
const PATH = "/admin/marketing/reports";
const str = (f: FormData, k: string, n: number) => String(f.get(k) ?? "").trim().slice(0, n);
async function run(q: PromiseLike<{ error: { message: string } | null }>) {
  const { error } = await q;
  if (error) throw new Error(error.message);
  revalidatePath(PATH);
}

export async function confirmReportAction(f: FormData) {
  const user = await requireAdmin();
  const on = f.get("on") === "1";
  await run(createClient().from("mkt_report")
    .update({ confirmed_at: on ? new Date().toISOString() : null, confirmed_by: on ? user.id : null, updated_at: new Date().toISOString() })
    .eq("id", str(f, "report_id", 40)));
}

export async function addCommentAction(f: FormData) {
  await requireAdmin();
  const body = str(f, "body", 2000);
  if (!body) return;
  await run(createClient().from("mkt_report_comment").insert({ report_id: str(f, "report_id", 40), item_key: str(f, "item_key", 60), body }));
}

/** 개선점 하나를 실행 항목으로. 기본 기한 = 다음 금요일(KST). 같은 개선점은 한 번만. */
export async function addActionFromImproveAction(f: FormData) {
  await requireAdmin();
  const kst = new Date(Date.now() + 9 * 3600e3);
  const add = ((5 - kst.getUTCDay() + 7) % 7) || 7;
  const due = new Date(kst.getTime() + add * 86400e3).toISOString().slice(0, 10);
  const pr = str(f, "priority", 4);
  await run(createClient().from("mkt_action").upsert({
    report_id: str(f, "report_id", 40), item_key: str(f, "item_key", 60), title: str(f, "title", 300), detail: str(f, "detail", 1000) || null,
    priority: ["high", "mid", "low"].includes(pr) ? pr : "mid", due,
  }, { onConflict: "report_id,item_key", ignoreDuplicates: true }));
}

export async function setActionStatusAction(f: FormData) {
  await requireAdmin();
  const status = str(f, "status", 10);
  if (!["todo", "doing", "done", "dropped"].includes(status)) throw new Error("잘못된 상태");
  await run(createClient().from("mkt_action")
    .update({ status, done_at: status === "done" ? new Date().toISOString() : null, updated_at: new Date().toISOString() })
    .eq("id", str(f, "id", 40)));
}
