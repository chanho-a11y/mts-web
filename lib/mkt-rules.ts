// 마케팅 분석 규칙 모듈(D-186 P1). 관리자 화면과 MCP 보고 도구가 같은 이 파일로 계산한다.
// DOM, Node 전용 API, 경로 별칭 import 를 쓰지 않는다(Node 에서 바로 테스트: npm run test:mkt).
// 저장 단위는 월요일 시작 주(KST) 하나. 월간은 주를 묶어 계산하고 따로 저장하지 않는다.

export type Agg = "s" | "l" | "a" | "r"; // 합계 | 기간 말 값 | 가중 평균 | 비율 재계산
export interface MetricMeta {
  label: string;
  agg?: Agg;      // 기본 s
  good?: 1 | -1 | 0; // 기본 1(오르면 좋음), -1 내리면 좋음, 0 중립
  w?: string;     // agg a: 가중 칸
  num?: string;   // agg r: 분자 칸
  den?: string;   // agg r: 분모 칸
  x?: number;     // agg r: 배수(퍼센트면 100)
}
export type Values = Record<string, number | null | undefined>;

// 채널 10개(D-186). 저장 지표와 파생 지표(agg r)를 한 사전에 둔다.
export const METRICS: Record<string, Record<string, MetricMeta>> = {
  lead: {
    inquiries: { label: "납품문의" },
    signups: { label: "사업자 가입" },
    approved: { label: "승인" },
    first_orders: { label: "첫 발주" },
    approval_rate: { label: "승인율(%)", agg: "r", num: "approved", den: "signups", x: 100 },
    first_order_rate: { label: "첫 발주율(%)", agg: "r", num: "first_orders", den: "signups", x: 100 },
  },
  web: {
    sessions: { label: "세션" },
    engaged: { label: "참여 세션" },
    users: { label: "사용자(근사)" },
    b2b_clicks: { label: "B2B 버튼 클릭" },
    form_starts: { label: "리드 폼 시작" },
    leads: { label: "리드(generate_lead)" },
    signups: { label: "가입(sign_up)" },
    lead_rate: { label: "리드 전환율(%)", agg: "r", num: "leads", den: "sessions", x: 100 },
  },
  content: {
    posts: { label: "발행 수" },
    views: { label: "글 조회" },
    b2b_clicks: { label: "글 기점 B2B 클릭" },
  },
  ai: {
    sessions: { label: "AI 유입 세션" },
    leads: { label: "AI 유입 리드" },
  },
  insta: {
    followers: { label: "팔로워", agg: "l" },
    reach: { label: "도달" },
    views: { label: "조회" },
    interactions: { label: "인터랙션" },
    saves: { label: "저장" },
    shares: { label: "공유" },
    link_clicks: { label: "링크 클릭" },
    posts: { label: "게시물 수" },
    engagement: { label: "참여율(%)", agg: "r", num: "interactions", den: "reach", x: 100 },
  },
  gsearch: {
    imp: { label: "노출" },
    clicks: { label: "클릭" },
    ctr: { label: "CTR(%)", agg: "r", num: "clicks", den: "imp", x: 100 },
    pos: { label: "평균 순위", agg: "a", w: "imp", good: -1 },
  },
  nblog: {
    views: { label: "조회수" },
    visitors: { label: "방문자" },
    search_in: { label: "검색 유입" },
    referral_in: { label: "외부 유입" },
    neighbors: { label: "이웃 수", agg: "l" },
    posts: { label: "발행 수" },
  },
  nsearch: {
    imp: { label: "노출" },
    clicks: { label: "클릭" },
    ctr: { label: "CTR(%)", agg: "r", num: "clicks", den: "imp", x: 100 },
  },
  email: {
    sent: { label: "발송" },
    opened: { label: "오픈" },
    clicked: { label: "클릭" },
    bounced: { label: "반송", good: -1 },
    open_rate: { label: "오픈율(%)", agg: "r", num: "opened", den: "sent", x: 100 },
  },
  ad: {
    imp: { label: "노출" },
    reach: { label: "도달" },
    clicks: { label: "클릭" },
    spend: { label: "비용", good: 0 },
    leads: { label: "Lead" },
    ctr: { label: "CTR(%)", agg: "r", num: "clicks", den: "imp", x: 100 },
    cpc: { label: "클릭당 비용", agg: "r", num: "spend", den: "clicks", x: 1, good: -1 },
    cpl: { label: "리드당 비용", agg: "r", num: "spend", den: "leads", x: 1, good: -1 },
  },
};

export function metaOf(ch: string, k: string): Required<Pick<MetricMeta, "agg" | "good">> & MetricMeta {
  const m = METRICS[ch]?.[k] ?? { label: k };
  return { agg: "s", good: 1, ...m } as Required<Pick<MetricMeta, "agg" | "good">> & MetricMeta;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** 여러 주의 값 목록 → 한 기간의 값. 값이 하나도 없으면 null. weeks 는 오래된 → 최근 순. */
export function aggKey(ch: string, k: string, weeks: Values[]): number | null {
  const m = metaOf(ch, k);
  const xs = weeks.map((w) => num(w[k]));
  const has = xs.filter((x): x is number => x !== null);
  if (m.agg === "l") {
    for (let i = xs.length - 1; i >= 0; i--) if (xs[i] !== null) return xs[i];
    return null;
  }
  if (m.agg === "r" && m.num && m.den) {
    let a = 0, b = 0, seen = false;
    for (const w of weeks) {
      const n = num(w[m.num]), d = num(w[m.den]);
      if (n !== null || d !== null) seen = true;
      a += n ?? 0; b += d ?? 0;
    }
    if (seen) return b ? round2((a / b) * (m.x ?? 1)) : null;
    return has.length ? round2(has.reduce((s, x) => s + x, 0) / has.length) : null; // 분모 칸이 없으면 저장된 비율의 평균
  }
  if (!has.length) return null;
  if (m.agg === "a") {
    if (m.w) {
      let sx = 0, sw = 0;
      weeks.forEach((w, i) => { const x = xs[i], ww = num(w[m.w!]); if (x !== null && ww) { sx += x * ww; sw += ww; } });
      if (sw) return round2(sx / sw);
    }
    return round2(has.reduce((s, x) => s + x, 0) / has.length);
  }
  return has.reduce((s, x) => s + x, 0);
}

// ---- 날짜(KST, 월요일 시작) ----
const KST = 9 * 3600 * 1000;
const DAY = 86400000;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);

/** 시각(ISO 또는 Date) → 그 시각의 KST 날짜가 든 주의 월요일 YYYY-MM-DD */
export function mondayKST(at: string | Date): string {
  const t = new Date(at).getTime() + KST;
  const dow = (new Date(t).getUTCDay() + 6) % 7; // 월=0
  return ymd(Math.floor(t / DAY) * DAY - dow * DAY);
}
/** 주 키(월요일)에 n주 더하기 */
export const addWeeks = (wk: string, n: number) => ymd(Date.parse(wk + "T00:00:00Z") + n * 7 * DAY);
/** 월간 키: 주의 월요일이 속한 달 */
export const monthOf = (wk: string) => wk.slice(0, 7);

export type Mode = "w" | "m";
export interface Period { key: string; weeks: string[]; values: Values }

/** 주 행(week → values) → 기간 묶음. 결과는 오래된 → 최근. */
export function periodSeries(rows: { week: string; values: Values }[], ch: string, mode: Mode): Period[] {
  const groups = new Map<string, { week: string; values: Values }[]>();
  for (const r of [...rows].sort((a, b) => a.week.localeCompare(b.week))) {
    const key = mode === "m" ? monthOf(r.week) : r.week;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  const keys = Object.keys(METRICS[ch] ?? {});
  return [...groups.entries()].map(([key, rs]) => {
    const values: Values = {};
    const ws = rs.map((r) => r.values);
    for (const k of keys) values[k] = aggKey(ch, k, ws);
    return { key, weeks: rs.map((r) => r.week), values };
  });
}

/** 달력상 바로 앞 기간 키(빈 기간을 건너뛰지 않는다) */
export function prevKey(key: string, mode: Mode): string {
  if (mode === "w") return addWeeks(key, -1);
  const [y, m] = key.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

export type Tone = "good" | "bad" | "flat" | "neutral" | "none";
export interface Delta { cur: number | null; prev: number | null; diff: number | null; pct: number | null; dir: -1 | 0 | 1; tone: Tone }

/** 화살표 방향 = 숫자 방향, 색(tone) = 좋고 나쁨. 비율 지표의 diff 는 %p. */
export function deltaOf(ch: string, k: string, cur: number | null | undefined, prev: number | null | undefined): Delta {
  const c = num(cur), p = num(prev);
  if (c === null || p === null) return { cur: c, prev: p, diff: null, pct: null, dir: 0, tone: "none" };
  const diff = round2(c - p);
  const dir = (Math.sign(diff) as -1 | 0 | 1);
  const good = metaOf(ch, k).good;
  const tone: Tone = dir === 0 ? "flat" : good === 0 ? "neutral" : dir === good ? "good" : "bad";
  return { cur: c, prev: p, diff, pct: p ? round2((diff / Math.abs(p)) * 100) : null, dir, tone };
}

/** 기간 idx 의 직전 비교. 직전 기간이 비어 있으면 prev 가 null("직전 없음"). */
export function compareAt(series: Period[], idx: number, ch: string, mode: Mode) {
  const cur = series[idx];
  const prev = series.find((p) => p.key === prevKey(cur.key, mode)) ?? null;
  const deltas: Record<string, Delta> = {};
  for (const k of Object.keys(METRICS[ch] ?? {})) deltas[k] = deltaOf(ch, k, cur.values[k], prev?.values[k]);
  return { cur, prev, deltas };
}

/** 기간이 끝났나(주: 일요일이 오늘보다 앞, 월: 그 달 마지막 주의 일요일이 오늘보다 앞) */
export function periodDone(key: string, mode: Mode, now: Date = new Date()): boolean {
  const today = ymd(now.getTime() + KST);
  let lastMonday = key;
  if (mode === "m") {
    let w = mondayKST(key + "-01T00:00:00+09:00");
    if (monthOf(w) !== key) w = addWeeks(w, 1);
    while (monthOf(addWeeks(w, 1)) === key) w = addWeeks(w, 1);
    lastMonday = w;
  }
  return ymd(Date.parse(lastMonday + "T00:00:00Z") + 6 * DAY) < today;
}

// ---- B2B 리드(결과 지표) ----
/** 2026-12-11 까지 가입한 사업자는 기존 거래처(D-186). 이 시각 이후 가입만 신규. */
export const NEW_SINCE = "2026-12-12T00:00:00+09:00";

export type LeadChannel =
  | "direct" | "organic_search" | "paid_search" | "social" | "paid_social" | "ai_assistant" | "email" | "blog" | "referral"
  | "word_of_mouth" | "sales_visit" | "other";

const HEARD_TO_CHANNEL: Record<string, LeadChannel> = {
  naver_search: "organic_search", google_search: "organic_search", instagram: "social", naver_blog: "blog",
  ai: "ai_assistant", referral: "word_of_mouth", ad: "paid_social", visit: "sales_visit", other: "other",
};

/** 채널 판정(D-186): 1 마지막 비직접 유입(UTM, 리퍼러) → 2 고객 선택 → 3 첫 유입 → 4 direct */
export function resolveLeadChannel(last: string | null | undefined, heard: string | null | undefined, first: string | null | undefined): LeadChannel {
  if (last && last !== "direct") return last as LeadChannel;
  if (heard && HEARD_TO_CHANNEL[heard]) return HEARD_TO_CHANNEL[heard];
  if (first && first !== "direct") return first as LeadChannel;
  return "direct";
}

export interface LeadEvent {
  kind: "inquiry" | "signup";
  at: string;                    // 접수 또는 가입 시각
  channel: string | null;        // 마지막 유입 채널
  first_channel: string | null;  // 첫 유입 채널
  heard_from: string | null;
  approved_at: string | null;    // signup 만
  first_order_at: string | null; // signup 만
}

/**
 * 리드 이벤트 → 주별 결과 행. 승인과 첫 발주는 가입 주에 센다(같은 묶음의 전환을 보려고).
 * 첫 주 ~ upto 주의 빈 주는 0 으로 채운다(결과 지표의 0 은 실제 0).
 * 사업자 가입은 NEW_SINCE 이후만 센다. 문의는 전부 센다.
 */
export function leadWeekRows(events: LeadEvent[], upto: string | Date, newSince = NEW_SINCE) {
  const since = Date.parse(newSince);
  const rows = new Map<string, { week: string; values: Values; byChannel: Record<string, number> }>();
  const row = (wk: string) => {
    if (!rows.has(wk)) rows.set(wk, { week: wk, values: { inquiries: 0, signups: 0, approved: 0, first_orders: 0 }, byChannel: {} });
    return rows.get(wk)!;
  };
  const inc = (v: Values, k: string) => { v[k] = (v[k] ?? 0) + 1; };
  for (const e of events) {
    if (e.kind === "signup" && Date.parse(e.at) < since) continue;
    const r = row(mondayKST(e.at));
    const ch = resolveLeadChannel(e.channel, e.heard_from, e.first_channel);
    r.byChannel[ch] = (r.byChannel[ch] ?? 0) + 1;
    if (e.kind === "inquiry") { inc(r.values, "inquiries"); continue; }
    inc(r.values, "signups");
    if (e.approved_at) inc(r.values, "approved");
    if (e.first_order_at) inc(r.values, "first_orders");
  }
  if (!rows.size) return [];
  const weeks = [...rows.keys()].sort();
  const last = mondayKST(upto);
  for (let w = weeks[0]; w <= last; w = addWeeks(w, 1)) row(w);
  return [...rows.values()].sort((a, b) => a.week.localeCompare(b.week));
}

// ---- 저장 행 병합(화면과 MCP 공용) ----
export interface StoredRow { channel: string; scope: string; week: string; ref: string; metrics: any; src: string }

/** 같은 채널, 같은 주의 week 행들을 지표별로 합친다. 자동 수집 값이 직접 입력(manual, csv)보다 우선. */
export function mergeWeeks(rows: StoredRow[], ch: string): { week: string; values: Values }[] {
  const by = new Map<string, Values>();
  const manual = (r: StoredRow) => (r.src === "manual" || r.src === "csv" ? 1 : 0);
  for (const r of rows.filter((x) => x.channel === ch && x.scope === "week").sort((a, b) => manual(b) - manual(a))) {
    const v = by.get(r.week) ?? {};
    for (const [k, x] of Object.entries(r.metrics ?? {})) if (typeof x === "number") v[k] = x; // 뒤(자동)가 앞(수동)을 덮는다
    by.set(r.week, v);
  }
  return [...by.entries()].map(([week, values]) => ({ week, values }));
}

/** 여러 주의 유입 목록(scope src)을 이름별로 합쳐 큰 순서 상위 n */
export function srcMerge(rows: StoredRow[], ch: string, ref: string, weeks: string[], n = 10) {
  const sum = new Map<string, number[]>();
  let cols: string[] = [];
  for (const r of rows) {
    if (r.channel !== ch || r.scope !== "src" || r.ref !== ref || !weeks.includes(r.week)) continue;
    cols = r.metrics?.cols ?? cols;
    for (const [name, ...vals] of r.metrics?.items ?? []) {
      const cur = sum.get(name) ?? vals.map(() => 0);
      sum.set(name, cur.map((x: number, i: number) => x + (Number(vals[i]) || 0)));
    }
  }
  return { cols, items: [...sum.entries()].sort((a, b) => b[1][0] - a[1][0]).slice(0, n) as [string, number[]][] };
}

/** 유입 경로 종류(scope src 의 ref) */
export const SRC_KINDS: Record<string, { ref: string; label: string }[]> = {
  web: [{ ref: "source", label: "세션 출처 / 매체" }, { ref: "landing", label: "첫 방문 페이지" }],
  content: [{ ref: "page", label: "많이 본 글" }],
  gsearch: [{ ref: "query", label: "검색어" }],
};
