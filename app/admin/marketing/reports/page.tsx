import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { addActionFromImproveAction, addCommentAction, confirmReportAction, setActionStatusAction } from "./actions";

export const dynamic = "force-dynamic";

// D-186 P4: 주간 마케팅 보고. 앱은 분석하지 않는다. 본문은 Claude 가 MCP(commerce_mkt_report_save)로 게시하고,
// 여기서는 읽기, 확인, 항목별 코멘트, 개선점 → 실행 항목만 한다(자동 등록 없음).

const VERDICT: Record<string, [string, string]> = { good: ["잘되고 있음", "bg-emerald-100 text-emerald-800"], mixed: ["보통", "bg-amber-100 text-amber-800"], bad: ["개선 필요", "bg-red-100 text-red-800"] };
const TONE: Record<string, string> = { good: "text-emerald-700", bad: "text-red-700" };
const STATUS: Record<string, string> = { todo: "할 일", doing: "진행 중", done: "완료", dropped: "보류" };
const PRI: Record<string, string> = { high: "높음", mid: "보통", low: "낮음" };

function Comments({ reportId, itemKey, list }: { reportId: string; itemKey: string; list: any[] }) {
  const mine = list.filter((c) => c.item_key === itemKey);
  return (
    <div className="mt-2 border-t pt-2">
      {mine.map((c) => <p key={c.id} className="text-xs text-neutral-700">💬 {c.body} <span className="text-neutral-400">{String(c.created_at).slice(0, 10)}</span></p>)}
      <form action={addCommentAction} className="mt-1 flex gap-1">
        <input type="hidden" name="report_id" value={reportId} /><input type="hidden" name="item_key" value={itemKey} />
        <input name="body" maxLength={2000} placeholder="코멘트" className="flex-1 rounded border px-2 py-1 text-xs" />
        <button className="rounded border px-2 text-xs">남기기</button>
      </form>
    </div>
  );
}

export default async function ReportsPage({ searchParams }: { searchParams: { week?: string } }) {
  const supabase = createClient();
  const { data: list } = await supabase.from("mkt_report").select("id,week,title,confirmed_at").is("archived_at", null).order("week", { ascending: false }).limit(26);
  const week = searchParams.week ?? list?.[0]?.week;
  const { data: r } = week
    ? await supabase.from("mkt_report").select("*").eq("week", week).is("archived_at", null).maybeSingle()
    : { data: null };
  const [{ data: comments }, { data: actions }, { data: openActions }] = r
    ? await Promise.all([
        supabase.from("mkt_report_comment").select("*").eq("report_id", r.id).is("archived_at", null).order("created_at"),
        supabase.from("mkt_action").select("*").eq("report_id", r.id),
        supabase.from("mkt_action").select("*, mkt_report(week)").in("status", ["todo", "doing"]).order("due"),
      ])
    : [{ data: [] }, { data: [] }, { data: [] }];
  const cm = comments ?? [];
  const actByKey = new Map((actions ?? []).map((a: any) => [a.item_key, a]));
  const b = (r?.body ?? {}) as any;

  return (
    <main className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-2xl font-bold">주간 마케팅 보고</h1>
        <Link href="/admin/analytics?tab=marketing" className="text-sm underline">분석 › 마케팅 탭</Link>
      </div>

      <nav className="flex flex-wrap gap-1">
        {(list ?? []).map((x: any) => (
          <Link key={x.id} href={`?week=${x.week}`} className={`rounded-full border px-3 py-1 text-xs ${x.week === week ? "bg-black text-white" : "bg-white"}`}>
            {x.week}{x.confirmed_at ? " ✔" : ""}
          </Link>
        ))}
        {!list?.length && <p className="text-sm text-neutral-500">아직 게시된 보고가 없습니다. Claude 가 commerce_mkt_report_save 로 게시합니다.</p>}
      </nav>

      {!!openActions?.length && (
        <section className="rounded-xl border p-4">
          <h2 className="mb-2 text-sm font-semibold">열린 실행 항목</h2>
          <table className="w-full text-sm">
            <tbody>
              {openActions.map((a: any) => (
                <tr key={a.id} className="border-t">
                  <td className="py-1">{a.title}<span className="ml-2 text-xs text-neutral-400">{a.mkt_report?.week} 보고 · {a.item_key}</span></td>
                  <td className="text-xs">{PRI[a.priority]}</td><td className="text-xs">기한 {a.due ?? "-"}</td>
                  <td>
                    <div className="flex gap-1">
                      {(["todo", "doing", "done", "dropped"] as const).map((s) => (
                        <form key={s} action={setActionStatusAction}>
                          <input type="hidden" name="id" value={a.id} /><input type="hidden" name="status" value={s} />
                          <button disabled={a.status === s} className={`rounded border px-2 text-[11px] ${a.status === s ? "bg-neutral-800 text-white" : ""}`}>{STATUS[s]}</button>
                        </form>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {r && (
        <article className="space-y-5">
          <header className="rounded-xl border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-lg font-semibold">{r.title}</h2>
                <p className="text-xs text-neutral-500">지표 기간 {r.period_label} · 작성 {String(r.updated_at).slice(0, 16).replace("T", " ")} · Claude 분석</p>
              </div>
              <form action={confirmReportAction}>
                <input type="hidden" name="report_id" value={r.id} /><input type="hidden" name="on" value={r.confirmed_at ? "0" : "1"} />
                <button className={`rounded-full px-4 py-1.5 text-xs ${r.confirmed_at ? "border" : "bg-black text-white"}`}>{r.confirmed_at ? "확인 취소" : "✔ 확인"}</button>
              </form>
            </div>
            {r.summary && <p className="mt-3 text-sm">{r.summary}</p>}
            <ul className="mt-2 list-disc pl-5 text-sm">{(b.headline ?? []).map((h: string, i: number) => <li key={i}>{h}</li>)}</ul>
            <Comments reportId={r.id} itemKey="summary" list={cm} />
          </header>

          <section className="grid gap-4 md:grid-cols-2">
            {(b.channels ?? []).map((c: any) => (
              <div key={c.ch} className="rounded-xl border p-4">
                <div className="flex items-center justify-between">
                  <h3 className="font-semibold">{c.label}</h3>
                  {VERDICT[c.verdict] && <span className={`rounded px-2 py-0.5 text-[11px] ${VERDICT[c.verdict][1]}`}>{VERDICT[c.verdict][0]}</span>}
                </div>
                <p className="mt-1 text-sm">{c.headline}</p>
                {!!c.kpis?.length && (
                  <div className="mt-2 flex flex-wrap gap-3 text-xs">
                    {c.kpis.map((k: any, i: number) => (
                      <span key={i}>{k.label} <b>{k.cur ?? "-"}</b> <span className={TONE[k.tone] ?? "text-neutral-500"}>{k.pct == null ? "" : `${k.pct > 0 ? "▲" : k.pct < 0 ? "▼" : "■"} ${Math.abs(k.pct)}%`}</span></span>
                    ))}
                  </div>
                )}
                {!!c.good?.length && <ul className="mt-2 space-y-1 text-sm">{c.good.map((g: string, i: number) => <li key={i}>👍 {g}</li>)}</ul>}
                {(c.improve ?? []).map((it: any) => {
                  const act = actByKey.get(it.key) as any;
                  return (
                    <div key={it.key} className="mt-2 rounded bg-neutral-50 p-2 text-sm">
                      <p>🔧 <b>{it.text}</b> <span className="text-xs text-neutral-500">({PRI[it.priority] ?? it.priority})</span></p>
                      <p className="text-xs text-neutral-600">근거: {it.why}</p>
                      <p className="text-xs">→ {it.action}</p>
                      {act ? (
                        <p className="mt-1 text-xs text-neutral-500">실행 항목: {STATUS[act.status]} · 기한 {act.due ?? "-"}</p>
                      ) : (
                        <form action={addActionFromImproveAction} className="mt-1">
                          <input type="hidden" name="report_id" value={r.id} /><input type="hidden" name="item_key" value={it.key} />
                          <input type="hidden" name="title" value={it.action || it.text} /><input type="hidden" name="detail" value={`${it.text} / 근거: ${it.why}`} />
                          <input type="hidden" name="priority" value={it.priority} />
                          <button className="rounded border bg-white px-2 py-0.5 text-xs">＋ 실행 항목으로 등록</button>
                        </form>
                      )}
                      <Comments reportId={r.id} itemKey={it.key} list={cm} />
                    </div>
                  );
                })}
                <Comments reportId={r.id} itemKey={`ch:${c.ch}`} list={cm} />
              </div>
            ))}
          </section>

          {b.lead_analysis && (
            <section className="rounded-xl border p-4"><h3 className="font-semibold">B2B 리드 분석</h3><p className="mt-1 whitespace-pre-wrap text-sm">{b.lead_analysis}</p><Comments reportId={r.id} itemKey="lead" list={cm} /></section>
          )}
          {b.next_plan && (
            <section className="rounded-xl border p-4">
              <h3 className="font-semibold">다음 주 계획</h3>
              <ul className="mt-1 list-disc pl-5 text-sm">{(b.next_plan.items ?? []).map((x: string, i: number) => <li key={i}>{x}</li>)}</ul>
              {!!b.next_plan.gaps?.length && <><p className="mt-2 text-xs font-semibold">빠진 것</p><ul className="list-disc pl-5 text-sm">{b.next_plan.gaps.map((x: string, i: number) => <li key={i}>{x}</li>)}</ul></>}
              <Comments reportId={r.id} itemKey="next_plan" list={cm} />
            </section>
          )}
          {!!b.checks?.length && (
            <section className="rounded-xl border border-amber-300 p-4">
              <h3 className="font-semibold">확인 필요</h3>
              <ul className="mt-1 list-disc pl-5 text-sm">{b.checks.map((x: string, i: number) => <li key={i}>{x}</li>)}</ul>
              <Comments reportId={r.id} itemKey="checks" list={cm} />
            </section>
          )}
        </article>
      )}
    </main>
  );
}
