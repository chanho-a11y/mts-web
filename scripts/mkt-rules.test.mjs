// 실행: npm run test:mkt  (Node 22, --experimental-strip-types)
import assert from "node:assert/strict";
import {
  aggKey, mondayKST, periodSeries, prevKey, deltaOf, compareAt, periodDone, resolveLeadChannel, leadWeekRows, addWeeks,
  mergeWeeks, srcMerge,
} from "../lib/mkt-rules.ts";

// 주 경계(KST): 일요일 23:30 KST 는 그 주, 월요일 00:10 KST 는 다음 주
assert.equal(mondayKST("2026-12-06T14:30:00Z"), "2026-11-30"); // 12/6(일) 23:30 KST
assert.equal(mondayKST("2026-12-06T15:10:00Z"), "2026-12-07"); // 12/7(월) 00:10 KST
assert.equal(mondayKST("2026-11-30"), "2026-11-30");
assert.equal(addWeeks("2026-12-28", 1), "2027-01-04");

// 지표 성격별 집계
const W = [{ reach: 100, interactions: 10, followers: 500 }, { reach: 300, interactions: 15, followers: null }];
assert.equal(aggKey("insta", "reach", W), 400);                 // 합계
assert.equal(aggKey("insta", "followers", W), 500);             // 기간 말: 마지막 non-null
assert.equal(aggKey("insta", "engagement", W), 6.25);           // 비율 재계산 25/400, 주별 평균(7.5)이 아님
assert.equal(aggKey("gsearch", "pos", [{ pos: 10, imp: 100 }, { pos: 2, imp: 300 }]), 4); // 노출 가중
assert.equal(aggKey("gsearch", "pos", [{ pos: 10 }, { pos: 2 }]), 6);                    // 가중 칸 없으면 단순 평균
assert.equal(aggKey("insta", "reach", [{}, {}]), null);          // 값 없음
assert.equal(aggKey("ad", "cpl", [{ spend: 30000, leads: 0 }]), null); // 분모 0

// 월 묶음: 11/30 월요일 주는 11월
const rows = [
  { week: "2026-11-23", values: { reach: 1 } }, { week: "2026-11-30", values: { reach: 2 } },
  { week: "2026-12-07", values: { reach: 4 } },
];
const m = periodSeries(rows, "insta", "m");
assert.deepEqual(m.map((p) => [p.key, p.values.reach, p.weeks.length]), [["2026-11", 3, 2], ["2026-12", 4, 1]]);
assert.equal(prevKey("2027-01", "m"), "2026-12");

// 직전 없음: 빈 주를 건너뛰어 더 앞 기간과 비교하지 않는다
const w = periodSeries([{ week: "2026-11-16", values: { reach: 9 } }, { week: "2026-11-30", values: { reach: 2 } }], "insta", "w");
const c = compareAt(w, 1, "insta", "w");
assert.equal(c.prev, null);
assert.equal(c.deltas.reach.tone, "none");

// 방향과 색: 평균 순위가 내려가면 dir -1, tone good. 광고비는 중립
assert.deepEqual([deltaOf("gsearch", "pos", 4, 6).dir, deltaOf("gsearch", "pos", 4, 6).tone], [-1, "good"]);
assert.equal(deltaOf("ad", "spend", 2, 1).tone, "neutral");
assert.equal(deltaOf("insta", "reach", 50, 100).pct, -50);
assert.equal(deltaOf("insta", "reach", 5, 0).pct, null);

// 진행 중 기간
const now = new Date("2026-12-11T03:00:00Z"); // 12/11(금) 12시 KST
assert.equal(periodDone("2026-11-30", "w", now), true);
assert.equal(periodDone("2026-12-07", "w", now), false);
assert.equal(periodDone("2026-11", "m", now), true);  // 11월 마지막 주(11/30~12/6) 끝남
assert.equal(periodDone("2026-12", "m", now), false);

// 채널 판정 우선순위
assert.equal(resolveLeadChannel("social", "naver_search", "organic_search"), "social");
assert.equal(resolveLeadChannel("direct", "naver_search", "social"), "organic_search");
assert.equal(resolveLeadChannel("direct", null, "social"), "social");
assert.equal(resolveLeadChannel(null, "bogus", null), "direct");
assert.equal(resolveLeadChannel("direct", "visit", null), "sales_visit");

// 리드 주 집계: 기존 거래처 가입 제외, 승인과 첫 발주는 가입 주, 빈 주 0
const ev = [
  { kind: "signup", at: "2026-12-10T01:00:00Z", channel: "direct", first_channel: null, heard_from: null, approved_at: "2026-12-10T02:00:00Z", first_order_at: null },
  { kind: "inquiry", at: "2026-12-14T01:00:00Z", channel: "direct", first_channel: null, heard_from: "instagram", approved_at: null, first_order_at: null },
  { kind: "signup", at: "2026-12-15T01:00:00Z", channel: "ai_assistant", first_channel: null, heard_from: null, approved_at: "2027-01-05T00:00:00Z", first_order_at: "2027-01-08T00:00:00Z" },
];
const lw = leadWeekRows(ev, "2026-12-29T00:00:00Z");
assert.deepEqual(lw.map((r) => r.week), ["2026-12-14", "2026-12-21", "2026-12-28"]);
assert.deepEqual(lw[0].values, { inquiries: 1, signups: 1, approved: 1, first_orders: 1 });
assert.deepEqual(lw[0].byChannel, { social: 1, ai_assistant: 1 });
assert.deepEqual(lw[1].values, { inquiries: 0, signups: 0, approved: 0, first_orders: 0 });
assert.equal(aggKey("lead", "approval_rate", lw.map((r) => r.values)), 100);
assert.deepEqual(leadWeekRows([], "2026-12-29"), []);

// 자동 수집 > 직접 입력(빈 칸만 직접 입력으로 채움)
const st = [
  { channel: "web", scope: "week", week: "2026-11-30", ref: "", src: "manual", metrics: { sessions: 999, leads: 2 } },
  { channel: "web", scope: "week", week: "2026-11-30", ref: "", src: "ga4", metrics: { sessions: 120 } },
  { channel: "web", scope: "src", week: "2026-11-30", ref: "source", src: "ga4", metrics: { cols: ["sessions"], items: [["a / b", 5], ["c / d", 9]] } },
  { channel: "web", scope: "src", week: "2026-12-07", ref: "source", src: "ga4", metrics: { cols: ["sessions"], items: [["a / b", 7]] } },
];
assert.deepEqual(mergeWeeks(st, "web"), [{ week: "2026-11-30", values: { sessions: 120, leads: 2 } }]);
assert.deepEqual(srcMerge(st, "web", "source", ["2026-11-30", "2026-12-07"]).items, [["a / b", [12]], ["c / d", [9]]]);

console.log("mkt-rules ok");
