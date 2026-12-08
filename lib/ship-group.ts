import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient, hasServiceRole } from "@/lib/supabase/admin";

// D-179 합배송 그룹(사업자, 계정은 따로이고 배송지와 송장이 하나인 매장 묶음. 현재 최현민 두 매장).
// 같은 그룹의 다른 계정이 이번 출고 주(목요일 0시 KST부터)에 결제완료 또는 준비중 주문을 갖고 있으면 이번 주문 배송비는 0원.
// 두 주문 합계가 10kg 이상이면 먼저 낸 배송비를 낸 계정의 정산액(shipping_credit)으로 남겨 다음 주문에서 뺀다.
// 그룹 테이블은 service-role 만 읽는다(RLS 정책 없음). 조회 실패나 테이블 미적용이면 그룹 없음으로 보고 기존 배송비를 그대로 쓴다.
const FREE_G = 10000;
const OPEN = ["paid", "preparing"];

// 주문 취합 조회 시작과 같은 기준: 가장 최근 목요일 0시(KST)
export function weekStartIso(now = new Date()): string {
  const k = new Date(now.getTime() + 9 * 3600e3);
  const back = (k.getUTCDay() - 4 + 7) % 7;
  const d = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate() - back);
  return new Date(d - 9 * 3600e3).toISOString();
}

type Item = { qty: number | null; cancelled_qty: number | null; product_variant: { weight_g: number | null } | null };
const weightOf = (items: Item[] | null | undefined) =>
  (items ?? []).reduce((s, i) => s + Math.max(0, (i.qty ?? 0) - (i.cancelled_qty ?? 0)) * (i.product_variant?.weight_g ?? 0), 0);

type Mate = { id: string; profile_id: string; shipping_fee: number; weightG: number };

// 같은 그룹 다른 계정의 이번 주 미출고 주문. 그룹이 아니면 null.
async function mateOrders(db: SupabaseClient, profileId: string, sinceIso: string, excludeOrderId?: string): Promise<Mate[] | null> {
  const { data: me, error: e1 } = await db.from("ship_group_member").select("group_key").eq("profile_id", profileId).maybeSingle();
  if (e1) throw e1;
  if (!me) return null;
  const { data: mem, error: e2 } = await db.from("ship_group_member").select("profile_id").eq("group_key", me.group_key).neq("profile_id", profileId);
  if (e2) throw e2;
  const ids = (mem ?? []).map((m) => m.profile_id as string);
  if (ids.length === 0) return null;
  const { data, error } = await db
    .from("orders")
    .select("id,profile_id,shipping_fee,order_item(qty,cancelled_qty,product_variant(weight_g))")
    .in("profile_id", ids).in("status", OPEN).gte("placed_at", sinceIso).order("placed_at");
  if (error) throw error;
  return (data ?? [])
    .filter((o) => o.id !== excludeOrderId)
    .map((o) => ({ id: o.id, profile_id: o.profile_id, shipping_fee: o.shipping_fee ?? 0, weightG: weightOf(o.order_item as unknown as Item[]) }));
}

export interface GroupQuote { grouped: boolean; creditKRW: number }

// 결제 화면 견적과 주문 생성에서 같은 판정을 쓴다. 국내 배송, 로그인 회원만.
export async function groupQuote(profileId: string | null, country: string): Promise<GroupQuote> {
  const none = { grouped: false, creditKRW: 0 };
  if (!profileId || country !== "KR" || !hasServiceRole) return none;
  try {
    const db = createAdminClient();
    const mates = await mateOrders(db, profileId, weekStartIso());
    if (mates === null) return none;   // 그룹 회원이 아니면 정산액도 없다(그룹 밖 고객은 쿼리 1회로 끝)
    const { data: cr, error } = await db.from("shipping_credit").select("amount").eq("profile_id", profileId).is("used_order_id", null);
    if (error) throw error;
    return { grouped: !!mates?.length, creditKRW: (cr ?? []).reduce((s, c) => s + (c.amount ?? 0), 0) };
  } catch (e) {
    console.error(`[ship-group-quote-failed] profile=${profileId}`, (e as Error)?.message);
    return none;
  }
}

// 결제완료 전이 직후 1회(approveOrder). 정산액 사용 표시, 그리고 합계 10kg 이상이면 먼저 낸 배송비를 정산액으로 남긴다.
// 실패는 결제를 되돌리지 않는다(로그로 남겨 주문 취합 보고에서 확인).
export async function settleGroupShipping(db: SupabaseClient, orderId: string): Promise<void> {
  try {
    const { data: o, error } = await db
      .from("orders")
      .select("id,order_no,profile_id,placed_at,shipping_address,order_item(qty,cancelled_qty,product_variant(weight_g))")
      .eq("id", orderId).maybeSingle();
    if (error) throw error;
    if (!o?.profile_id) return;
    const sa = (o.shipping_address ?? {}) as { ship_grouped?: boolean; ship_credit?: number };

    if ((sa.ship_credit ?? 0) > 0) {
      const { data: cr } = await db.from("shipping_credit").select("id,amount").eq("profile_id", o.profile_id).is("used_order_id", null).order("created_at");
      let left = sa.ship_credit ?? 0;
      for (const c of cr ?? []) {
        if (left <= 0) break;
        await db.from("shipping_credit").update({ used_order_id: o.id, used_at: new Date().toISOString() }).eq("id", c.id).is("used_order_id", null);
        left -= c.amount;
      }
      if (left > 0) console.warn(`[ship-credit-overused] order=${o.order_no} 남은 정산액보다 ${left}원 더 할인됨`);
    }

    if (!sa.ship_grouped) return;
    const mates = await mateOrders(db, o.profile_id, weekStartIso(new Date(o.placed_at)), o.id);
    if (!mates?.length) return;
    const total = weightOf(o.order_item as unknown as Item[]) + mates.reduce((s, m) => s + m.weightG, 0);
    if (total < FREE_G) return;
    for (const m of mates.filter((x) => x.shipping_fee > 0)) {
      const { error: ie } = await db.from("shipping_credit").insert({ profile_id: m.profile_id, amount: m.shipping_fee, source_order_id: m.id });
      if (ie && ie.code !== "23505") console.error(`[ship-credit-insert-failed] order=${o.order_no} source=${m.id}`, ie.message);
      else if (!ie) console.log(`[ship-credit] order=${o.order_no} 합계 ${total}g, ${m.shipping_fee}원 정산액 생성`);
    }
  } catch (e) {
    console.error(`[ship-group-settle-failed] order=${orderId}`, (e as Error)?.message);
  }
}
