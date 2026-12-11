import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import {
  METRICS, NEW_SINCE, addWeeks, compareAt, leadWeekRows, metaOf, mondayKST, periodDone, periodSeries, prevKey,
  type Delta, type LeadEvent, type Mode, type Period, type Values,
} from "@/lib/mkt-rules";
import { channelLabel } from "@/lib/attribution";
import { saveManualMetricAction, syncMarketingAction } from "./mkt-actions";

// D-186 P3: 마케팅 탭. 숫자는 lib/mkt-rules.ts 로만 계산한다(MCP 보고와 같은 함수).
// 화살표 방향 = 숫자 방향, 색 = 좋고 나쁨. 직전은 달력상 바로 앞 기간만(비면 "직전 없음").

const CHANNELS: { key: string; label: string }[] = [
  { key: "lead", label: "B2B 리드" }, { key: "web", label: "홈페이지" }, { key: "content", label: "자사몰 콘텐츠" },
  { key: "ai", label: "AI 유입" }, { key: "insta", label: "인스타" }, { key: "gsearch", label: "구글 검색" },
  { key: "nblog", label: "네이버 블로그" }, { key: "nsearch", label: "네이버 검색" }, { key: "email", label: "이메일" },
  { key: "ad", label: "광고" },
];
const SRC_KINDS: Record<string, { ref: string; label: string }[]> = {
  web: [{ ref: "source", label: "세션 출처 / 매체" }, { ref: "landing", label: "첫 방문 페이지" }],
  content: [{ ref: "page", label: "많이 본 글" }],
  gsearch: [{ ref: "query", label: "검색어" }],
};
const HISTORY = 52; // 주

interface Row { channel: string; scope: string; week: string; ref: string; metrics: any; src: string; note: string | null; updated_at: string }

function fmt(v: number | null | undefined, k?: string, ch?: string): string {
  if (v === null || v === undefined) return "-";
  const pctLike = ch && k && (metaOf(ch, k).agg === "r" && (metaOf(ch, k).x ?? 1) === 100);
  if (pctLike) return `${v}%`;
  const a = Math.abs(v);
  if (a >= 1e8) return `${(v / 1e8).toFixed(1)}억`;
  if (a >= 1e4) return `${(v / 1e4).toFixed(1)}만`;
  return Number.isInteger(v) ? v.toLocaleString("ko-KR") : String(v);
}
const toneCls: Record<string, string> = { good: "text-emerald-700", bad: "text-red-700", flat: "text-neutral-500", neutral: "text-neutral-500", none: "text-neutral-400" };
function deltaText(d: Delta, ch: string, k: string) {
  if (d.tone === "none") return "직전 없음";
  const arrow = d.dir > 0 ? "▲" : d.dir < 0 ? "▼" : "■";
  const isRate = metaOf(ch, k).agg === "r" && (metaOf(ch, k).x ?? 1) === 100;
  const body = isRate ? `${Math.abs(d.diff ?? 0)}%p` : d.pct === null ? fmt(Math.abs(d.diff ?? 0)) : `${Math.abs(d.pct)}%`;
  return `${arrow} ${body}`;
}
const label = (mode: Mode, key: string) => {
  if (mode === "m") return `${key.slice(0, 4)}년 ${Number(key.slice(5))}월`;
  const end = addWeeks(key, 1);
  const sun = new Date(Date.parse(end + "T00:00:00Z") - 86400000).toISOString().slice(5, 10).replace("-", "/");
  return `${key.slice(5).replace("-", "/")}~${sun}`;
};
const nextKey = (key: string, mode: Mode) => {
  if (mode === "w") return addWeeks(key, 1);
  const [y, m] = key.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
};

/** 같은 채널, 같은 주의 week 행들을 지표별로 합친다. 자동 수집 값이 직접 입력보다 우선. */
function mergeWeeks(rows: Row[], ch: string) {
  const by = new Map<string, Values>();
  const order = (r: Row) => (r.src === "manual" || r.src === "csv" ? 1 : 0);
  for (const r of rows.filter((x) => x.channel === ch && x.scope === "week").sort((a, b) => order(b) - order(a))) {
    const v = by.get(r.week) ?? {};
    for (const [k, x] of Object.entries(r.metrics ?? {})) if (typeof x === "number") v[k] = x; // 뒤(자동)가 앞(수동)을 덮는다
    by.set(r.week, v);
  }
  return [...by.entries()].map(([week, values]) => ({ week, values }));
}

/** 기간에 든 주들의 유입 목록을 이름별로 합쳐 큰 순서 상위 10 */
function srcMerge(rows: Row[], ch: string, ref: string, weeks: string[]) {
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
  return { cols, items: [...sum.entries()].sort((a, b) => b[1][0] - a[1][0]).slice(0, 10) };
}

function Bars({ data, curKey, prevK }: { data: { key: string; v: number | null; label: string }[]; curKey: string; prevK: string }) {
  const max = Math.max(1, ...data.map((d) => d.v ?? 0));
  const W = 640, H = 140, bw = W / data.length;
  return (
    <svg viewBox={`0 0 ${W} ${H + 18}`} className="w-full" role="img" aria-label="추이">
      {data.map((d, i) => {
        const h = d.v ? (d.v / max) * H : 0;
        const fill = d.key === curKey ? "#3C352C" : d.key === prevK ? "#C68D62" : "#E3DAC8";
        return (
          <g key={d.key}>
            <rect x={i * bw + 3} y={H - h} width={bw - 6} height={h} fill={fill}><title>{`${d.label}: ${d.v ?? "데이터 없음"}`}</title></rect>
            <text x={i * bw + bw / 2} y={H + 13} fontSize="9" textAnchor="middle" fill="#8A8173">{d.label.split("~")[0]}</text>
          </g>
        );
      })}
    </svg>
  );
}
function Spark({ vs }: { vs: (number | null)[] }) {
  const xs = vs.map((v) => v ?? 0); const max = Math.max(1, ...xs);
  const pts = xs.map((v, i) => `${(i / Math.max(1, xs.length - 1)) * 100},${24 - (v / max) * 22}`).join(" ");
  return <svg viewBox="0 0 100 26" className="mt-2 h-6 w-full" aria-hidden><polyline points={pts} fill="none" stroke="#C68D62" strokeWidth="1.5" /></svg>;
}

export default async function MarketingTab({ sp }: { sp: { ch?: string; mode?: string; p?: string; k?: string } }) {
  const ch = CHANNELS.find((c) => c.key === sp.ch)?.key ?? "lead";
  const mode: Mode = sp.mode === "m" ? "m" : "w";
  const supabase = createClient();
  const now = new Date();
  const since = addWeeks(mondayKST(now), -HISTORY);

  const { data: rowsRaw, error } = await supabase.from("mkt_metric")
    .select("channel,scope,week,ref,metrics,src,note,updated_at").is("archived_at", null).gte("week", since).order("week");
  if (error) console.error("[mkt] read", error.message);
  const rows = (rowsRaw ?? []) as Row[];

  let weekRows: { week: string; values: Values }[];
  let byChannel = new Map<string, Record<string, number>>();
  if (ch === "lead") {
    const { data: ev, error: e2 } = await supabase.rpc("admin_lead_events", { p_from: since + "T00:00:00+09:00", p_to: now.toISOString() });
    if (e2) console.error("[mkt] lead", e2.message);
    const lw = leadWeekRows((ev ?? []) as LeadEvent[], now);
    weekRows = lw.map((r) => ({ week: r.week, values: r.values }));
    byChannel = new Map(lw.map((r) => [r.week, r.byChannel]));
  } else {
    weekRows = mergeWeeks(rows, ch);
  }

  const series = periodSeries(weekRows, ch, mode);
  // 기본 기간: 가장 최근에 끝난 기간
  const thisKey = mode === "w" ? mondayKST(now) : mondayKST(now).slice(0, 7);
  const defKey = periodDone(thisKey, mode, now) ? thisKey : prevKey(thisKey, mode);
  const curKey = sp.p && /^\d{4}-\d{2}(-\d{2})?$/.test(sp.p) ? sp.p : defKey;
  const prevK = prevKey(curKey, mode);
  const idx = series.findIndex((s) => s.key === curKey);
  const empty: Period = { key: curKey, weeks: [], values: {} };
  const cmp = idx >= 0 ? compareAt(series, idx, ch, mode) : compareAt([...series, empty], series.length, ch, mode);
  const keys = Object.keys(METRICS[ch]);
  const k = keys.includes(sp.k ?? "") ? sp.k! : keys[0];

  // 최근 12기간(빈 기간 포함, 달력대로)
  const last12: string[] = [];
  for (let i = 0, kk = curKey; i < 12; i++, kk = prevKey(kk, mode)) last12.unshift(kk);
  const valAt = (key: string, kk: string) => series.find((s) => s.key === key)?.values[kk] ?? null;

  const href = (o: Partial<{ ch: string; mode: Mode; p: string; k: string }>) => {
    const q = new URLSearchParams({ tab: "marketing", ch: o.ch ?? ch, mode: o.mode ?? mode });
    const p = o.p ?? (o.mode && o.mode !== mode ? "" : curKey);
    if (p) q.set("p", p);
    if (o.k ?? (o.ch ? "" : k)) q.set("k", (o.k ?? k));
    return `/admin/analytics?${q}`;
  };
  const curWeeks = cmp.cur.weeks.length ? cmp.cur.weeks : mode === "w" ? [curKey] : [];
  const prevWeeks = cmp.prev?.weeks ?? (mode === "w" ? [prevK] : []);
  const chRows = rows.filter((r) => r.channel === ch);
  const lastSync = chRows.reduce<Record<string, string>>((m, r) => ((m[r.src] = m[r.src] && m[r.src] > r.updated_at ? m[r.src] : r.updated_at), m), {});

  return (
    <div className="space-y-6">
      <p className="text-xs text-neutral-500">이 탭은 위 기간 선택 대신 주(월~일, KST) 단위로 봅니다. 자동 수집은 매주 월요일 07시, 완결된 주만 저장합니다.</p>

      <nav className="flex flex-wrap gap-1">
        {CHANNELS.map((c) => (
          <Link key={c.key} href={href({ ch: c.key })} className={`rounded-full border px-3 py-1 text-xs ${c.key === ch ? "bg-black text-white" : "bg-white hover:bg-neutral-100"}`}>{c.label}</Link>
        ))}
      </nav>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        {(["w", "m"] as Mode[]).map((m) => (
          <Link key={m} href={href({ mode: m })} className={`rounded border px-2 py-1 text-xs ${m === mode ? "bg-neutral-800 text-white" : "bg-white"}`}>{m === "w" ? "주간" : "월간"}</Link>
        ))}
        <Link href={href({ p: prevK })} className="px-2">◀</Link>
        <b>{label(mode, curKey)}</b>
        {!periodDone(curKey, mode, now) && <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px]">진행 중</span>}
        {idx < 0 && <span className="rounded bg-neutral-100 px-2 py-0.5 text-[11px]">데이터 없음</span>}
        <Link href={href({ p: nextKey(curKey, mode) })} className="px-2">▶</Link>
        <Link href={href({ p: defKey })} className="rounded border px-2 py-1 text-xs">최근 완결</Link>
        <span className="text-xs text-neutral-500">직전 {label(mode, prevK)} 대비</span>
      </div>

      {ch === "lead" && (
        <p className="rounded bg-neutral-50 p-3 text-xs text-neutral-600">
          사업자 가입, 승인, 첫 발주는 {NEW_SINCE.slice(0, 10)} 이후 가입한 신규만 셉니다(그 전 거래처는 기존, D-186). 승인과 첫 발주는 가입 주에 셉니다. 납품문의는 전부 셉니다.
        </p>
      )}

      <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {keys.map((kk) => {
          const d = cmp.deltas[kk];
          const m = metaOf(ch, kk);
          return (
            <Link key={kk} href={href({ k: kk })} className={`rounded-xl border p-3 ${kk === k ? "border-black" : "hover:bg-neutral-50"}`}>
              <div className="text-xs text-neutral-500">{m.label}</div>
              <div className="mt-1 text-xl font-semibold">{fmt(d.cur, kk, ch)}</div>
              <div className={`text-xs ${toneCls[d.tone]}`}>{deltaText(d, ch, kk)}</div>
              <Spark vs={last12.map((p) => valAt(p, kk))} />
              <div className="mt-1 text-[10px] text-neutral-400">
                {m.agg === "l" ? "기간 말 기준" : m.agg === "a" ? "가중 평균" : m.agg === "r" ? "기간 합으로 계산" : "기간 합계"} · 직전 {fmt(d.prev, kk, ch)}
              </div>
            </Link>
          );
        })}
      </section>

      <section className="rounded-xl border p-4">
        <h3 className="mb-2 text-sm font-semibold">{metaOf(ch, k).label} 추이 (최근 12{mode === "w" ? "주" : "개월"})</h3>
        <Bars data={last12.map((p) => ({ key: p, v: valAt(p, k), label: label(mode, p) }))} curKey={curKey} prevK={prevK} />
        <p className="mt-1 text-[11px] text-neutral-400">진한 막대 = 선택 기간, 주황 = 직전, 빈 칸 = 데이터 없음(0 이 아님).</p>
      </section>

      {ch === "lead" && (
        <section className="rounded-xl border p-4">
          <h3 className="mb-2 text-sm font-semibold">채널별 리드 (문의 + 신규 가입)</h3>
          <table className="w-full text-sm">
            <thead><tr className="text-left text-neutral-500"><th className="py-1">채널</th><th>선택 기간</th><th>직전</th></tr></thead>
            <tbody>
              {(() => {
                const sumCh = (wks: string[]) => wks.reduce<Record<string, number>>((m, w) => { for (const [c, n] of Object.entries(byChannel.get(w) ?? {})) m[c] = (m[c] ?? 0) + n; return m; }, {});
                const a = sumCh(curWeeks), b = sumCh(prevWeeks);
                const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort((x, y) => (a[y] ?? 0) - (a[x] ?? 0));
                if (!names.length) return <tr><td colSpan={3} className="py-2 text-neutral-400">이 기간 리드 없음</td></tr>;
                return names.map((n) => (
                  <tr key={n} className="border-t"><td className="py-1">{n === "word_of_mouth" ? "지인, 거래처 소개" : n === "sales_visit" ? "방문 영업" : n === "other" ? "기타" : channelLabel(n)}</td><td>{a[n] ?? 0}</td><td>{b[n] ?? 0}</td></tr>
                ));
              })()}
            </tbody>
          </table>
          <p className="mt-2 text-[11px] text-neutral-400">판정 순서: 마지막 유입(UTM, 리퍼러) → "어떻게 알고 오셨나요" → 첫 유입 → 직접 방문. 직접 방문 비율이 오르면 측정 누수부터 의심합니다.</p>
        </section>
      )}

      {(SRC_KINDS[ch] ?? []).map((s) => {
        const a = srcMerge(rows, ch, s.ref, curWeeks), b = srcMerge(rows, ch, s.ref, prevWeeks);
        const prevMap = new Map(b.items.map(([n, v]) => [n, v]));
        return (
          <section key={s.ref} className="rounded-xl border p-4">
            <h3 className="mb-2 text-sm font-semibold">{s.label} 상위 10</h3>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-neutral-500"><th className="py-1">이름</th>{a.cols.map((c) => <th key={c}>{c}</th>)}<th>직전</th></tr></thead>
              <tbody>
                {a.items.length ? a.items.map(([n, v]) => (
                  <tr key={n} className="border-t"><td className="max-w-[320px] truncate py-1" title={n}>{n}</td>{v.map((x, i) => <td key={i}>{fmt(x)}</td>)}<td className="text-neutral-500">{fmt(prevMap.get(n)?.[0] ?? null)}</td></tr>
                )) : <tr><td colSpan={3} className="py-2 text-neutral-400">데이터 없음</td></tr>}
              </tbody>
            </table>
          </section>
        );
      })}

      <section className="rounded-xl border p-4">
        <h3 className="mb-2 text-sm font-semibold">전체 지표 비교</h3>
        <table className="w-full text-sm">
          <thead><tr className="text-left text-neutral-500"><th className="py-1">지표</th><th>선택 기간</th><th>직전</th><th>증감</th></tr></thead>
          <tbody>
            {keys.map((kk) => { const d = cmp.deltas[kk]; return (
              <tr key={kk} className="border-t"><td className="py-1">{metaOf(ch, kk).label}</td><td>{fmt(d.cur, kk, ch)}</td><td>{fmt(d.prev, kk, ch)}</td><td className={toneCls[d.tone]}>{deltaText(d, ch, kk)}</td></tr>
            ); })}
          </tbody>
        </table>
      </section>

      {ch !== "lead" && (
        <details className="rounded-xl border p-4">
          <summary className="cursor-pointer text-sm font-semibold">원본 주간 행과 직접 입력</summary>
          <p className="mt-2 text-xs text-neutral-500">
            마지막 저장: {Object.entries(lastSync).map(([s, t]) => `${s} ${t.slice(0, 16).replace("T", " ")}`).join(", ") || "없음"}
          </p>
          <table className="mt-2 w-full text-xs">
            <thead><tr className="text-left text-neutral-500"><th className="py-1">주</th><th>출처</th><th>값</th><th>메모</th></tr></thead>
            <tbody>
              {chRows.filter((r) => r.scope === "week").slice(-24).reverse().map((r) => (
                <tr key={r.week + r.src + r.ref} className="border-t align-top">
                  <td className="py-1">{r.week}</td><td>{r.src}</td>
                  <td className="font-mono">{Object.entries(r.metrics ?? {}).map(([a, b]) => `${a}=${b}`).join(" ")}</td><td>{r.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <form action={saveManualMetricAction} className="mt-4 flex flex-wrap items-end gap-2">
            <input type="hidden" name="channel" value={ch} />
            <label className="text-xs">주(월요일)<input type="date" name="week" required defaultValue={defKey.length === 10 ? defKey : mondayKST(now)} className="mt-1 block rounded border px-2 py-1" /></label>
            {keys.filter((kk) => metaOf(ch, kk).agg !== "r").map((kk) => (
              <label key={kk} className="text-xs">{metaOf(ch, kk).label}<input name={`m_${kk}`} inputMode="decimal" className="mt-1 block w-24 rounded border px-2 py-1" /></label>
            ))}
            <label className="text-xs">메모<input name="note" maxLength={200} className="mt-1 block w-40 rounded border px-2 py-1" /></label>
            <button className="rounded-full bg-black px-4 py-1.5 text-xs text-white">직접 입력 저장</button>
          </form>
          <p className="mt-1 text-[11px] text-neutral-400">직접 입력은 자동 수집 값이 없는 칸에만 화면에 반영됩니다. 네이버 블로그, 네이버 검색, 광고는 현재 직접 입력으로 채웁니다.</p>
        </details>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-neutral-500">수동 수집(GA4, Search Console, 인스타, 자사 DB)</span>
        {[["4", "지난 4주 다시 수집"], ["26", "26주 채우기"]].map(([n, t]) => (
          <form key={n} action={syncMarketingAction}>
            <input type="hidden" name="weeks" value={n} />
            <button className="rounded-full border px-3 py-1 text-xs">{t}</button>
          </form>
        ))}
      </div>
    </div>
  );
}
