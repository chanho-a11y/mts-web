// 마케팅 지표 수집기(D-186 P2). 서버 전용. 완결된 주(월~일, KST)만 모아 mkt_metric 에 upsert 한다.
// 소스: GA4(web, ai, content 조회), Search Console(gsearch), 인스타그램(insta), 자사 DB(email, content 발행 수).
// 리드(lead)는 저장하지 않는다(admin_lead_events 로 계산). 네이버와 광고는 직접 입력(P5, P6).
// 원칙: 측정 시작 전 0 은 저장하지 않는다. 데이터가 없는 주는 행을 만들지 않는다. 사람이 넣은 값(manual)은 다른 행이라 덮지 않는다.
import { createAdminClient } from "@/lib/supabase/admin";
import { ga4Configured, ga4RunReport, googleAccessToken } from "@/lib/ga4";
import { classifyChannel } from "@/lib/attribution";
import { BRAND, loadToken } from "@/lib/social/publisher";
import { addWeeks, mondayKST } from "@/lib/mkt-rules";

export interface MetricRow {
  channel: string; scope: "week" | "content" | "src"; week: string; ref: string;
  ref_label?: string | null; url?: string | null; metrics: Record<string, unknown>; src: string; note?: string | null;
}
type Acc = Map<string, Record<string, number>>; // week → 값

const GA4_START = "2026-07-20"; // 자사몰 발행(2026-07-21, D-071) 주 월요일. 이전 주는 수집하지 않는다
const GSC_SITE = process.env.GSC_SITE || "sc-domain:mtspace.coffee";
const IG_GRAPH = `https://graph.instagram.com/${process.env.IG_API_VERSION || "v21.0"}`;
const TOP = 20;

const DAY = 86400000;
const dayBefore = (wk: string) => new Date(Date.parse(wk + "T00:00:00Z") - DAY).toISOString().slice(0, 10);
const ga4Date = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
const kstUnix = (wk: string) => Math.floor(Date.parse(wk + "T00:00:00+09:00") / 1000);

function add(acc: Acc, wk: string, k: string, v: number) {
  const o = acc.get(wk) ?? {};
  o[k] = (o[k] ?? 0) + v;
  acc.set(wk, o);
}
/** 주별 이름 → 값들 묶음을 상위 TOP + 기타 로 접는다(src scope 저장 형태). */
function topItems(m: Map<string, number[]>, cols: string[], note: string) {
  const items = [...m.entries()].sort((a, b) => b[1][0] - a[1][0]);
  const head = items.slice(0, TOP).map(([n, v]) => [n, ...v]);
  const rest = items.slice(TOP);
  if (rest.length) head.push(["기타", ...cols.map((_, i) => rest.reduce((s, [, v]) => s + (v[i] ?? 0), 0))]);
  return { cols, items: head, note };
}
function srcRows(channel: string, ref: string, byWeek: Map<string, Map<string, number[]>>, cols: string[], src: string, note: string): MetricRow[] {
  return [...byWeek.entries()].map(([week, m]) => ({ channel, scope: "src" as const, week, ref, metrics: topItems(m, cols, note), src }));
}
function bump(byWeek: Map<string, Map<string, number[]>>, wk: string, name: string, vals: number[]) {
  const m = byWeek.get(wk) ?? new Map<string, number[]>();
  const cur = m.get(name) ?? vals.map(() => 0);
  m.set(name, cur.map((x, i) => x + (vals[i] ?? 0)));
  byWeek.set(wk, m);
}
const weekRows = (channel: string, acc: Acc, src: string, note?: string): MetricRow[] =>
  [...acc.entries()].map(([week, metrics]) => ({ channel, scope: "week" as const, week, ref: "", metrics, src, note: note ?? null }));

// ---------------- GA4 ----------------
const INTERNAL = { notExpression: { filter: { fieldName: "testDataFilterName", stringFilter: { value: "Internal Traffic" } } } };
const isAi = (src: string, med: string) => classifyChannel(src, med, src.includes(".") ? src : null) === "ai_assistant";

/** 내부 접속 제외 필터(D-186, GA4 필터는 테스트 상태 유지 D-131)로 먼저 시도하고, 거부되면 필터 없이 다시 받는다. */
async function run(body: Record<string, unknown>, extra?: Record<string, unknown>) {
  const withInternal = extra ? { andGroup: { expressions: [INTERNAL, extra] } } : INTERNAL;
  const r = await ga4RunReport({ ...body, dimensionFilter: withInternal, limit: 100000 });
  if (r) return { rows: r, internalExcluded: true };
  const r2 = await ga4RunReport({ ...body, ...(extra ? { dimensionFilter: extra } : {}), limit: 100000 });
  return { rows: r2, internalExcluded: false };
}

async function collectGa4(first: string, last: string): Promise<MetricRow[]> {
  if (!ga4Configured()) throw new Error("GA4 환경변수 없음");
  const from = first < GA4_START ? GA4_START : first;
  const dateRanges = [{ startDate: from, endDate: dayBefore(addWeeks(last, 1)) }];
  const web: Acc = new Map(), ai: Acc = new Map(), content: Acc = new Map();
  const srcByWeek = new Map<string, Map<string, number[]>>();
  const landByWeek = new Map<string, Map<string, number[]>>();
  const pageByWeek = new Map<string, Map<string, number[]>>();

  const r1 = await run({ dateRanges, dimensions: [{ name: "date" }, { name: "sessionSource" }, { name: "sessionMedium" }],
    metrics: [{ name: "sessions" }, { name: "engagedSessions" }, { name: "totalUsers" }] });
  if (!r1.rows) throw new Error("GA4 세션 조회 실패");
  for (const { dims: [d, s, m], metrics: [ses, eng, usr] } of r1.rows) {
    const wk = mondayKST(ga4Date(d));
    add(web, wk, "sessions", ses); add(web, wk, "engaged", eng); add(web, wk, "users", usr);
    if (isAi(s, m)) add(ai, wk, "sessions", ses);
    bump(srcByWeek, wk, `${s} / ${m}`, [ses]);
  }

  const EVENTS: Record<string, string> = { b2b_cta_click: "b2b_clicks", lp_form_start: "form_starts", generate_lead: "leads", sign_up: "signups" };
  const r2 = await run({ dateRanges, dimensions: [{ name: "date" }, { name: "eventName" }, { name: "sessionSource" }, { name: "sessionMedium" }],
    metrics: [{ name: "eventCount" }] }, { filter: { fieldName: "eventName", inListFilter: { values: Object.keys(EVENTS) } } });
  for (const { dims: [d, ev, s, m], metrics: [n] } of r2.rows ?? []) {
    const wk = mondayKST(ga4Date(d));
    add(web, wk, EVENTS[ev], n);
    if (ev === "generate_lead" && isAi(s, m)) add(ai, wk, "leads", n);
  }

  const r3 = await run({ dateRanges, dimensions: [{ name: "date" }, { name: "landingPage" }], metrics: [{ name: "sessions" }] });
  for (const { dims: [d, lp], metrics: [ses] } of r3.rows ?? []) bump(landByWeek, mondayKST(ga4Date(d)), lp || "(not set)", [ses]);

  const r4 = await run({ dateRanges, dimensions: [{ name: "date" }, { name: "pagePath" }], metrics: [{ name: "screenPageViews" }] },
    { filter: { fieldName: "pagePath", stringFilter: { matchType: "FULL_REGEXP", value: "^/(en/)?(blogs|education)(/.*)?$" } } });
  for (const { dims: [d, p], metrics: [v] } of r4.rows ?? []) {
    const wk = mondayKST(ga4Date(d));
    add(content, wk, "views", v);
    bump(pageByWeek, wk, p, [v]);
  }

  const note = r1.internalExcluded ? "GA4, 내부 접속 제외" : "GA4, 내부 접속 제외 실패(포함됨)";
  return [
    ...weekRows("web", web, "ga4", note), ...weekRows("ai", ai, "ga4", note), ...weekRows("content", content, "ga4", note),
    ...srcRows("web", "source", srcByWeek, ["sessions"], "ga4", "세션 출처 / 매체"),
    ...srcRows("web", "landing", landByWeek, ["sessions"], "ga4", "첫 방문 페이지"),
    ...srcRows("content", "page", pageByWeek, ["views"], "ga4", "블로그, 교육 페이지 조회"),
  ];
}

// ---------------- Search Console ----------------
async function gsc(token: string, body: Record<string, unknown>) {
  const res = await fetch(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
  });
  if (!res.ok) throw new Error(`Search Console ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return ((await res.json()) as { rows?: { keys: string[]; clicks: number; impressions: number; position: number }[] }).rows ?? [];
}

async function collectGsc(allWeeks: string[]): Promise<MetricRow[]> {
  const weeks = allWeeks.filter((w) => w >= GA4_START); // 7/20 이전은 구 Shopify 사이트(D-186 결정 12: 섞지 않음)
  if (!weeks.length) return [];
  const token = await googleAccessToken("https://www.googleapis.com/auth/webmasters.readonly");
  if (!token) throw new Error("서비스 계정 토큰 없음");
  const acc: Acc = new Map();
  const rows = await gsc(token, { startDate: weeks[0], endDate: dayBefore(addWeeks(weeks[weeks.length - 1], 1)), dimensions: ["date"], rowLimit: 25000 });
  for (const r of rows) {
    const wk = mondayKST(r.keys[0]);
    add(acc, wk, "imp", r.impressions); add(acc, wk, "clicks", r.clicks); add(acc, wk, "_posw", r.position * r.impressions);
  }
  for (const o of acc.values()) { o.pos = o.imp ? Math.round((o._posw / o.imp) * 100) / 100 : 0; delete o._posw; }
  const qByWeek = new Map<string, Map<string, number[]>>();
  for (const wk of acc.keys()) {
    const q = await gsc(token, { startDate: wk, endDate: dayBefore(addWeeks(wk, 1)), dimensions: ["query"], rowLimit: TOP });
    for (const r of q) bump(qByWeek, wk, r.keys[0], [r.impressions, r.clicks]);
  }
  return [...weekRows("gsearch", acc, "gsc"), ...srcRows("gsearch", "query", qByWeek, ["imp", "clicks"], "gsc", "검색어 상위 20(노출순)")];
}

// ---------------- 인스타그램 ----------------
const IG_METRICS: Record<string, string> = {
  reach: "reach", views: "views", total_interactions: "interactions", saves: "saves", shares: "shares", profile_links_taps: "link_clicks",
};
async function ig<T>(path: string, token: string, params: Record<string, string>): Promise<T> {
  const res = await fetch(`${IG_GRAPH}${path}?${new URLSearchParams({ ...params, access_token: token })}`, { cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Instagram ${res.status}: ${String((body as any)?.error?.message ?? "").slice(0, 160)}`);
  return body as T;
}

async function collectInsta(weeks: string[]): Promise<MetricRow[]> {
  const igUserId = (process.env[`IG_USER_ID_${BRAND.toUpperCase()}`] ?? "").trim();
  const state = await loadToken(createAdminClient());
  if (!igUserId || !state?.token) throw new Error("인스타 계정 ID 또는 토큰 없음");
  const token = state.token;
  const acc: Acc = new Map();
  type Ins = { data?: { name: string; total_value?: { value?: number } }[] };
  const fetchWeek = async (wk: string, metrics: string[]) => ig<Ins>(`/${igUserId}/insights`, token, {
    metric: metrics.join(","), metric_type: "total_value", period: "day", since: String(kstUnix(wk)), until: String(kstUnix(addWeeks(wk, 1))),
  });
  const failed: string[] = [];
  for (const wk of weeks) {
    let data: Ins["data"] = [];
    try { data = (await fetchWeek(wk, Object.keys(IG_METRICS))).data; } catch {
      // 한 지표가 막혀도 나머지는 받는다
      for (const m of Object.keys(IG_METRICS)) {
        try { data = [...(data ?? []), ...((await fetchWeek(wk, [m])).data ?? [])]; } catch { if (!failed.includes(m)) failed.push(m); }
      }
    }
    for (const d of data ?? []) if (IG_METRICS[d.name]) add(acc, wk, IG_METRICS[d.name], d.total_value?.value ?? 0);
  }
  // 게시물 수(주별), 팔로워(현재 값 → 마지막 주에만)
  type Media = { data?: { timestamp: string }[]; paging?: { next?: string } };
  const since = Date.parse(weeks[0] + "T00:00:00+09:00");
  let page = await ig<Media>(`/${igUserId}/media`, token, { fields: "timestamp", limit: "100" });
  for (let i = 0; i < 10; i++) {
    for (const m of page.data ?? []) {
      const wk = mondayKST(m.timestamp);
      if (weeks.includes(wk)) add(acc, wk, "posts", 1);
    }
    const oldest = page.data?.[page.data.length - 1]?.timestamp;
    if (!page.paging?.next || !oldest || Date.parse(oldest) < since) break;
    const r = await fetch(page.paging.next, { cache: "no-store" });
    if (!r.ok) break;
    page = (await r.json()) as Media;
  }
  const me = await ig<{ followers_count?: number }>(`/${igUserId}`, token, { fields: "followers_count" });
  const last = weeks[weeks.length - 1];
  if (typeof me.followers_count === "number") add(acc, last, "followers", me.followers_count);
  const note = failed.length ? `Instagram, 받지 못한 지표: ${failed.join(", ")}` : "Instagram";
  return weekRows("insta", acc, "ig", note);
}

// ---------------- 자사 DB(이메일, 글 발행 수) ----------------
async function collectDb(weeks: string[]): Promise<MetricRow[]> {
  const db = createAdminClient();
  const from = new Date(Date.parse(weeks[0] + "T00:00:00+09:00")).toISOString();
  const to = new Date(Date.parse(addWeeks(weeks[weeks.length - 1], 1) + "T00:00:00+09:00")).toISOString();
  const email: Acc = new Map(), content: Acc = new Map();
  const { data: mails, error: e1 } = await db.from("email_send_log").select("created_at,opened_at,clicked_at,bounced_at").gte("created_at", from).lt("created_at", to);
  if (e1) throw new Error("email_send_log: " + e1.message);
  for (const m of mails ?? []) {
    const wk = mondayKST(m.created_at);
    add(email, wk, "sent", 1);
    if (m.opened_at) add(email, wk, "opened", 1);
    if (m.clicked_at) add(email, wk, "clicked", 1);
    if (m.bounced_at) add(email, wk, "bounced", 1);
  }
  const { data: posts, error: e2 } = await db.from("content_post").select("published_at").eq("status", "published").gte("published_at", from).lt("published_at", to);
  if (e2) throw new Error("content_post: " + e2.message);
  for (const p of posts ?? []) add(content, mondayKST(p.published_at as string), "posts", 1);
  return [...weekRows("email", email, "resend", "자사 발송 기록"), ...weekRows("content", content, "manual", "자사몰 글 발행 수")];
}

/** 최근 완결 주 n개(오래된 → 최근) */
export function lastWeeks(n: number, now = new Date()): string[] {
  const last = addWeeks(mondayKST(now), -1);
  return Array.from({ length: n }, (_, i) => addWeeks(last, i - n + 1));
}

export interface SyncResult { weeks: [string, string]; saved: number; sources: Record<string, string>; errors: string[] }

/** 전체 수집. 소스 하나가 실패해도 나머지는 저장한다. */
export async function collectAll(n = 4): Promise<SyncResult> {
  const weeks = lastWeeks(n);
  const out: SyncResult = { weeks: [weeks[0], weeks[weeks.length - 1]], saved: 0, sources: {}, errors: [] };
  const jobs: [string, () => Promise<MetricRow[]>][] = [
    ["ga4", () => collectGa4(weeks[0], weeks[weeks.length - 1])],
    ["gsc", () => collectGsc(weeks)],
    ["ig", () => collectInsta(weeks)],
    ["db", () => collectDb(weeks)],
  ];
  const db = createAdminClient();
  const results = await Promise.allSettled(jobs.map(([, f]) => f()));
  for (let i = 0; i < jobs.length; i++) {
    const [name] = jobs[i];
    const r = results[i];
    if (r.status === "rejected") { out.sources[name] = "실패"; out.errors.push(`${name}: ${(r.reason as Error)?.message ?? r.reason}`); continue; }
    const rows = r.value;
    const now = new Date().toISOString();
    // content 발행 수(src=manual)는 사람이 넣는 값과 겹치지 않게 ref 를 따로 둔다
    const payload = rows.map((x) => ({ ...x, ref: x.src === "manual" ? "posts_auto" : x.ref, updated_at: now }));
    if (payload.length) {
      const { error } = await db.from("mkt_metric").upsert(payload, { onConflict: "channel,scope,week,ref,src" });
      if (error) { out.sources[name] = "저장 실패"; out.errors.push(`${name} 저장: ${error.message}`); continue; }
    }
    out.saved += payload.length;
    out.sources[name] = `${payload.length}행`;
  }
  return out;
}
