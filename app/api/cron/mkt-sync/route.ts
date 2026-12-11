import { NextResponse } from "next/server";
import { cronAuthed } from "@/lib/cron-auth";
import { hasServiceRole } from "@/lib/supabase/admin";
import { collectAll } from "@/lib/mkt-collect";
import { sendEmail, emailLayout } from "@/lib/email";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// 마케팅 지표 주간 수집(D-186). Vercel Cron 매주 월요일 07:00 KST(일 22:00 UTC).
// 지난 4주를 다시 받아 늦게 확정되는 값까지 맞춘다. 실패한 소스가 있으면 대표에게 메일 1통.
export async function GET(req: Request) {
  if (!cronAuthed(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!hasServiceRole) return NextResponse.json({ error: "no_service_role" }, { status: 503 });
  const r = await collectAll(4);
  if (r.errors.length) {
    const to = process.env.CONTACT_NOTIFY_EMAIL || "chanho@mtspace.coffee";
    const body = `<p>기간 ${r.weeks[0]} 주 ~ ${r.weeks[1]} 주</p><ul>${r.errors.map((e) => `<li>${e.replace(/</g, "&lt;")}</li>`).join("")}</ul>
      <p><a href="https://mtspace.coffee/admin/analytics?tab=marketing">분석 화면 열기</a></p>`;
    await sendEmail(to, "[마케팅 수집] 일부 소스 실패", emailLayout("마케팅 지표 수집 중 실패한 소스가 있습니다", body)).catch(() => undefined);
  }
  return NextResponse.json(r);
}
