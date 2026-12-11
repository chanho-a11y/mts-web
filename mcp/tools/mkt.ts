import { z } from "zod";
import { withTool } from "../policy";
import type { ToolContext } from "../types";
import {
  METRICS, SRC_KINDS, NEW_SINCE, addWeeks, compareAt, leadWeekRows, mergeWeeks, metaOf, mondayKST, periodSeries, prevKey, srcMerge,
  type LeadEvent, type StoredRow,
} from "@/lib/mkt-rules";

/**
 * 주간 마케팅 보고(D-186 P4).
 * 숫자는 관리자 마케팅 탭과 같은 lib/mkt-rules.ts 로 계산한다(화면과 보고의 숫자가 어긋나지 않게).
 * DB 접근은 mcp_reader + SECURITY DEFINER 함수 3개(mcp_mkt_inputs, mcp_mkt_report_save, mcp_mkt_reports)뿐이다.
 * 보고는 내부 문서다. 거래처명과 매출 금액은 넣어도 되지만 연락처, 이메일, 주소는 넣지 않는다(D-186 결정 9).
 */
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CH_LABEL: Record<string, string> = {
  lead: "B2B 리드", web: "홈페이지", content: "자사몰 콘텐츠", ai: "AI 유입", insta: "인스타그램", gsearch: "구글 검색",
  nblog: "네이버 블로그", nsearch: "네이버 검색", email: "이메일", ad: "광고",
};
const weekOf = (w: string | undefined) => {
  const last = addWeeks(mondayKST(new Date()), -1); // 가장 최근에 끝난 주
  if (!w) return last;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(w) || mondayKST(w) !== w) throw new Error("week 는 월요일 날짜(YYYY-MM-DD)여야 합니다");
  return w;
};
const sunday = (wk: string) => new Date(Date.parse(addWeeks(wk, 1) + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);

async function rpcJson(ctx: ToolContext, fn: string, args: Record<string, unknown>) {
  const { data, error } = await ctx.db.rpc(fn, args);
  if (error) throw new Error(`${fn} 실패: ${error.message}`);
  return data as any;
}

function channelBlock(ch: string, weekRows: { week: string; values: Record<string, number | null | undefined> }[], week: string, rows: StoredRow[]) {
  const ws = periodSeries(weekRows, ch, "w");
  const ms = periodSeries(weekRows, ch, "m");
  const at = (series: typeof ws, key: string, mode: "w" | "m") => {
    const i = series.findIndex((s) => s.key === key);
    if (i < 0) return { period: key, compare_to: prevKey(key, mode), has_data: false };
    const c = compareAt(series, i, ch, mode);
    return {
      period: key, compare_to: prevKey(key, mode), has_data: true, prev_has_data: !!c.prev,
      metrics: Object.fromEntries(Object.entries(c.deltas).map(([k, d]) => [k, { label: metaOf(ch, k).label, ...d }])),
    };
  };
  const trendWeeks = Array.from({ length: 8 }, (_, i) => addWeeks(week, i - 7));
  const trend = Object.fromEntries(Object.keys(METRICS[ch]).map((k) => [k, trendWeeks.map((w) => ws.find((s) => s.key === w)?.values[k] ?? null)]));
  const sources = Object.fromEntries((SRC_KINDS[ch] ?? []).map((s) => [s.ref, {
    label: s.label, current: srcMerge(rows, ch, s.ref, [week]), previous: srcMerge(rows, ch, s.ref, [addWeeks(week, -1)]),
  }]));
  const stored = rows.filter((r) => r.channel === ch && r.scope === "week");
  return {
    ch, label: CH_LABEL[ch],
    weekly: at(ws, week, "w"),
    monthly: at(ms, week.slice(0, 7), "m"),
    trend_8w: { weeks: trendWeeks, values: trend },
    sources,
    data_status: {
      stored_weeks: new Set(stored.map((r) => r.week)).size,
      last_week: stored.length ? stored[stored.length - 1].week : null,
      sources: [...new Set(stored.map((r) => r.src))],
      notes: [...new Set(stored.filter((r) => r.week === week).map((r: any) => r.note).filter(Boolean))],
    },
  };
}

// ─────────────────────────────────────────────────────────────
export const mktReportData = {
  name: "commerce_mkt_report_data",
  config: {
    title: "주간 마케팅 보고 데이터",
    description:
      "주간 마케팅 보고에 쓸 숫자 묶음을 돌려준다. 관리자 분석 > 마케팅 탭과 같은 함수로 계산한다. " +
      "채널 10개(lead, web, content, ai, insta, gsearch, nblog, nsearch, email, ad) 각각: 주간 비교(기준 주 vs 바로 앞 주), 월간 비교, 최근 8주 추이, 유입 경로 상위 10(현 주, 직전 주), 데이터 상태. " +
      "lead 는 납품문의 + 신규 사업자 가입(2026-12-12 이후 가입만, 그 전은 기존 거래처) → 승인 → 첫 발주, 채널별 표 포함. " +
      "previous_reports 에 지난 보고 목록과 직전 보고의 개선점 실행 상태가 들어 있다. " +
      "모든 숫자는 기준 주(월~일, KST) 하나와 그 전 주로 맞춘다. 데이터가 없으면 지어내지 말고 checks 에 적을 것.",
    inputSchema: { week: z.string().optional().describe("보고 기준 주의 월요일 YYYY-MM-DD. 생략하면 가장 최근에 끝난 주") },
    outputSchema: {
      week: z.string(), period: z.string(), compare_week: z.string(),
      channels: z.array(z.record(z.any())), lead: z.record(z.any()), previous_reports: z.record(z.any()), rules: z.record(z.any()),
    },
    annotations: RO,
  },
  handler: withTool<{ week?: string }>("commerce_mkt_report_data", "analytics:read", async (args, ctx) => {
    const week = weekOf(args.week);
    const inputs = await rpcJson(ctx, "mcp_mkt_inputs", { p_since: addWeeks(week, -26) });
    const rows = ((inputs?.metrics ?? []) as StoredRow[]).filter((r) => r.week <= week);
    const channels = Object.keys(METRICS).filter((c) => c !== "lead").map((ch) => channelBlock(ch, mergeWeeks(rows, ch), week, rows));

    const lw = leadWeekRows((inputs?.lead_events ?? []) as LeadEvent[], sunday(week) + "T12:00:00+09:00");
    const leadBlock = channelBlock("lead", lw.map((r) => ({ week: r.week, values: r.values })), week, []);
    const byCh = (w: string) => lw.find((r) => r.week === w)?.byChannel ?? {};

    const list = await rpcJson(ctx, "mcp_mkt_reports", { p_week: null, p_limit: 4 });
    const prior = (list ?? []).find((r: any) => r.week < week);
    const priorDetail = prior ? await rpcJson(ctx, "mcp_mkt_reports", { p_week: prior.week, p_limit: 1 }) : null;

    return {
      week, period: `${week} ~ ${sunday(week)}`, compare_week: addWeeks(week, -1),
      channels,
      lead: { ...leadBlock, by_channel: { current: byCh(week), previous: byCh(addWeeks(week, -1)) }, new_since: NEW_SINCE,
        channel_rule: "마지막 비직접 유입(UTM, 리퍼러) → 고객 선택(어떻게 알고 오셨나요) → 첫 유입 → direct. direct 비율 상승은 측정 누수 신호" },
      previous_reports: { list: list ?? [], prior_detail: priorDetail },
      rules: {
        arrow: "dir 은 숫자 방향, tone 은 좋고 나쁨(good, bad, neutral, flat, none). 평균 순위와 비용은 내려가면 good",
        rates: "비율 지표는 기간 합으로 다시 나눈 값. 증감 diff 는 %p",
        empty: "has_data=false 또는 tone=none 은 데이터 없음(0 이 아님)",
        privacy: "연락처, 이메일, 주소는 보고에 넣지 않는다",
      },
    };
  }),
};

// ─────────────────────────────────────────────────────────────
const Improve = z.object({
  text: z.string().min(1).max(300), why: z.string().min(1).max(500).describe("근거 숫자(현, 직전, 증감)"),
  action: z.string().min(1).max(300).describe("다음 주에 할 구체 행동"), priority: z.enum(["high", "mid", "low"]),
});
const Channel = z.object({
  ch: z.string(), label: z.string().optional(), verdict: z.enum(["good", "mixed", "bad"]), headline: z.string().max(200),
  kpis: z.array(z.object({ label: z.string(), cur: z.number().nullable(), prev: z.number().nullable(), pct: z.number().nullable().optional(), tone: z.string() })).max(8).default([]),
  good: z.array(z.string().max(300)).max(6).default([]),
  improve: z.array(Improve).max(6).default([]),
});

export const mktReportSave = {
  name: "commerce_mkt_report_save",
  config: {
    title: "주간 마케팅 보고 저장",
    description:
      "주간 마케팅 보고를 관리자 화면(/admin/marketing/reports)에 게시한다. 같은 주는 덮어쓴다. 대표가 확인한 보고는 overwrite=true 없이 덮지 않는다. " +
      "개선점 key(예 insta:i1)는 서버가 순서대로 붙인다. 대표가 개선점을 실행 항목으로 등록하면 key 로 연결되므로, 다시 쓸 때 개선점 순서를 함부로 바꾸지 말 것. " +
      "먼저 commerce_mkt_report_data 를 읽고, 모든 잘되는 점과 개선점에 숫자 근거를 넣는다. 연락처, 이메일, 주소는 넣지 않는다. " +
      "본문 문장에는 긴 줄표와 가운뎃점을 쓰지 않는다(MTSPACE 표기 규칙).",
    inputSchema: {
      week: z.string().optional().describe("보고 기준 주 월요일. 생략하면 가장 최근에 끝난 주"),
      title: z.string().min(1).max(200).describe("예: 12월 1주 마케팅 보고 (지표 11/30~12/6)"),
      summary: z.string().max(1000).optional(),
      headline: z.array(z.string().max(300)).min(1).max(6),
      channels: z.array(Channel).max(10),
      lead_analysis: z.string().max(2000).optional(),
      next_plan: z.object({ items: z.array(z.string().max(300)).max(10).default([]), gaps: z.array(z.string().max(300)).max(10).default([]) }).optional(),
      checks: z.array(z.string().max(300)).max(10).default([]).describe("데이터 누락, 툴 오류, 확인 필요"),
      overwrite: z.boolean().default(false),
    },
    outputSchema: { id: z.string(), week: z.string(), created: z.boolean(), improve_keys: z.array(z.string()), admin_url: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  handler: withTool<any>("commerce_mkt_report_save", "content:write", async (args, ctx) => {
    const week = weekOf(args.week);
    const keys: string[] = [];
    const channels = (args.channels ?? []).map((c: any) => ({
      ...c, label: c.label ?? CH_LABEL[c.ch] ?? c.ch,
      improve: (c.improve ?? []).map((it: any, i: number) => { const key = `${c.ch}:i${i + 1}`; keys.push(key); return { key, ...it }; }),
    }));
    const body = { headline: args.headline, channels, lead_analysis: args.lead_analysis ?? null, next_plan: args.next_plan ?? null, checks: args.checks ?? [] };
    const r = await rpcJson(ctx, "mcp_mkt_report_save", {
      p_week: week, p_title: args.title, p_period_label: `${week} ~ ${sunday(week)}`, p_summary: args.summary ?? null, p_body: body, p_overwrite: !!args.overwrite,
    });
    return { id: String(r.id), week, created: !!r.created, improve_keys: keys, admin_url: `/admin/marketing/reports?week=${week}` };
  }),
};

// ─────────────────────────────────────────────────────────────
export const mktReports = {
  name: "commerce_mkt_reports",
  config: {
    title: "주간 마케팅 보고 조회",
    description: "week 없이 부르면 최근 보고 목록(확인 여부, 코멘트 수, 실행 항목 상태별 수). week 를 주면 본문, 대표 코멘트, 개선점 실행 항목(todo, doing, done, dropped)을 돌려준다. 지난 개선점의 처리 여부 점검에 쓴다.",
    inputSchema: { week: z.string().optional(), limit: z.number().int().min(1).max(52).default(8) },
    outputSchema: { reports: z.any() },
    annotations: RO,
  },
  handler: withTool<{ week?: string; limit?: number }>("commerce_mkt_reports", "analytics:read", async (args, ctx) => {
    const reports = await rpcJson(ctx, "mcp_mkt_reports", { p_week: args.week ? weekOf(args.week) : null, p_limit: args.limit ?? 8 });
    return { reports: reports ?? null };
  }),
};
