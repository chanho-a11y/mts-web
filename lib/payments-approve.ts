import type { SupabaseClient } from "@supabase/supabase-js";
import { sendEmail, orderConfirmationHtml, orderConfirmationSubject, orderAdminNotifyHtml } from "./email";
import { expectedShipDate, orderEmailLang, isIntlShipping } from "./ship-date";
import { settleGroupShipping } from "./ship-group";

export interface ApproveExtra { provider?: string; tid?: string; captureId?: string; raw?: unknown;
  // H-2: PG 가 실제 승인한 금액(주문 통화 기준 정수). 제공 시 order.grand_total 과 일치할 때만 결제완료 전이.
  paidAmount?: number | null;
  // S7(D-160): PG 승인응답에 실린 주문번호(MOID/P_OID). 지금은 대조 로그만 남긴다.
  pgOrderNo?: string | null }
export interface ApproveResult { ok: boolean; already?: boolean; orderNo?: string; reason?: string }

// 주문 결제 승인 확정 — 멱등. payment.paid + orders.paid 로 전이(created·expired에서만).
// 신규 결제완료 전이 시 1회에 한해 주문확인 메일(고객)+주문접수 알림(관리자) 발송(메일 실패는 승인에 영향 없음).
export async function approveOrder(db: SupabaseClient, orderId: string, extra: ApproveExtra = {}): Promise<ApproveResult> {
  const { data: order } = await db
    .from("orders")
    .select("id,order_no,status,grand_total,currency,email,shipping_address,order_item(title_snapshot,sku,qty,line_total,variant_id,cancelled_qty)")
    .eq("id", orderId)
    .maybeSingle();
  if (!order) return { ok: false, reason: "order_not_found" };

  // ponytail: 불일치는 경고 로그만(결제를 막지 않음). 한 달 관찰해 오탐 0건이면 금액 대조처럼 fail-closed 로 바꾼다.
  if (extra.pgOrderNo && extra.pgOrderNo !== order.order_no) {
    console.warn(`[approve-orderno-mismatch] order=${order.order_no} pg=${extra.pgOrderNo} provider=${extra.provider}`);
  }

  // 멱등: 이미 결제완료+ 단계면 통과
  const alreadyPaid = ["paid", "preparing", "shipped", "in_transit", "delivered"].includes(order.status);

  // H-2: PG 확정 금액 검증 — 이미 결제완료가 아닌 신규 승인에 한해, 금액이 파싱된 경우 정확히 일치해야 함.
  // (금액 미파싱 시엔 로깅만 하고 통과 = 알 수 없는 응답형식으로 정상결제를 막지 않기 위함. 파싱되면 fail-closed.)
  if (!alreadyPaid && extra.paidAmount != null && Number.isFinite(extra.paidAmount)) {
    const expected = Number(order.grand_total);
    if (Math.round(extra.paidAmount) !== Math.round(expected)) {
      console.error(`[approve-amount-mismatch] order=${order.order_no} expected=${expected} paid=${extra.paidAmount} provider=${extra.provider}`);
      // 승인 거절 + 결제 레코드에 불일치 표시(결제완료로 전이하지 않음)
      await db.from("payment").update({ status: "amount_mismatch", raw_response: (extra.raw ?? null) as object }).eq("order_id", orderId);
      return { ok: false, reason: "amount_mismatch", orderNo: order.order_no };
    }
  }

  const pUpd: Record<string, unknown> = { status: "paid", approved_at: new Date().toISOString() };
  if (extra.tid) pUpd.pg_tid = extra.tid;
  if (extra.captureId) pUpd.capture_id = extra.captureId;
  if (extra.raw !== undefined) pUpd.raw_response = extra.raw as object;
  await db.from("payment").update(pUpd).eq("order_id", orderId);

  // expired 도 포함 — 미결제 만료 처리(24h) 뒤 PG 승인이 늦게 도착하는 경우를 되살리는 안전망.
  // (결제는 됐는데 주문만 만료 상태로 남는 사고 방지)
  if (!alreadyPaid && (order.status === "created" || order.status === "expired")) {
    if (order.status === "expired") console.warn(`[approve-after-expire] order=${order.order_no} 만료 처리된 주문에 승인이 도착해 결제완료로 되살림`);
    // O1(D-160): 상태 전이를 조건부로 한다. 모바일 노티와 브라우저 리턴이 동시에 와도 실제로 상태를 바꾼 한 건만
    // 아래 재고 차감과 메일 발송을 한다(이전엔 둘 다 통과해 주문확인, 관리자 알림 메일이 두 번 나갈 수 있었다).
    // 업데이트 자체가 오류면 기존 동작(계속 진행)을 유지한다.
    const { data: won, error: wonErr } = await db
      .from("orders")
      .update({ status: "paid", paid_at: new Date().toISOString() })
      .eq("id", orderId)
      .in("status", ["created", "expired"])
      .select("id");
    if (wonErr) console.error(`[approve-status-update-failed] order=${order.order_no}`, wonErr.message);
    else if (!won || won.length === 0) {
      console.log(`[approve-dup-callback] order=${order.order_no} 다른 콜백이 먼저 결제완료로 전이함`);
      return { ok: true, already: true, orderNo: order.order_no };
    }

    // D-101: 재고 차감은 '결제완료' 시점. (구: 출고 시점 차감 → 관리자가 출고를 누르지 않으면 영원히 미차감)
    // 멱등 보장은 두 겹 — ① 이 블록은 created/expired → paid 신규 전이 1회만 진입
    //                    ② DB 부분 유니크 인덱스 inventory_ledger_order_uniq(variant_id, ref_id) where reason='order'
    // 동일 variant 가 여러 order_item 행으로 들어온 경우를 대비해 variant 단위로 합산 후 1행만 기록한다.
    // 차감 실패는 결제 승인을 되돌리지 않는다(고객 결제는 이미 완료) — 로그로 남겨 수동 보정한다.
    try {
      const oItems = ((order as { order_item?: { variant_id?: string | null; qty?: number | null; cancelled_qty?: number | null }[] }).order_item) ?? [];
      const byVariant = new Map<string, number>();
      for (const it of oItems) {
        const net = (it.qty ?? 0) - (it.cancelled_qty ?? 0);
        if (!it.variant_id || net <= 0) continue;
        byVariant.set(it.variant_id, (byVariant.get(it.variant_id) ?? 0) + net);
      }
      if (byVariant.size > 0) {
        const rows = Array.from(byVariant, ([variant_id, qty]) => ({
          variant_id, delta: -qty, reason: "order", ref_id: order.order_no,
        }));
        const { error: ledErr } = await db.from("inventory_ledger").insert(rows);
        // 23505 = unique_violation → 이미 차감된 주문(재승인·중복 콜백). 정상 상황이므로 경고만.
        if (ledErr && ledErr.code !== "23505") {
          console.error(`[inventory-deduct-failed] order=${order.order_no}`, ledErr.message);
        } else if (!ledErr) {
          console.log(`[inventory-deduct] order=${order.order_no} variants=${rows.length}`);
        }
      }
    } catch (e) {
      console.error(`[inventory-deduct-threw] order=${order.order_no}:`, (e as Error)?.message);
    }

    // D-179 합배송 정산(정산액 사용 표시, 합계 10kg 이상이면 먼저 낸 배송비를 정산액으로). 내부에서 실패를 삼킨다.
    await settleGroupShipping(db, orderId);

    // 주문확인 메일 (신규 결제완료 전이 시에만)
    if (order.email) {
      const name = (order.shipping_address as { recipient?: string } | null)?.recipient;
      try {
        // D-174: 예상 출고일(결제완료 시각, 한국 시간 기준)과 메일 언어(해외 배송지 또는 영어 사이트 주문 = 영어)
        const lang = orderEmailLang(order.shipping_address);
        const shipDate = expectedShipDate(new Date());
        const r = await sendEmail(
          order.email,
          orderConfirmationSubject(order.order_no, lang),
          orderConfirmationHtml(order.order_no, name, order.grand_total, order.currency, {
            lang,
            intl: isIntlShipping(order.shipping_address),
            shipDateLabel: lang === "en" ? shipDate.en : shipDate.ko,
          }),
        );
        console.log(`[order-confirm-email] order=${order.order_no} to=${order.email}`, r);
      } catch (e) {
        console.warn(`[order-confirm-email] send threw for order=${order.order_no}:`, (e as Error)?.message);
      }
    } else {
      console.warn(`[order-confirm-email] skipped: no email on order ${order.order_no}`);
    }

    // 관리자 주문 접수 알림 (신규 결제완료 전이 시 1회). 수신처=ORDER_NOTIFY_TO(기본 chanho@mtspace.coffee).
    // 고객 메일 유무와 무관하게 항상 발송. 실패는 승인에 영향 없음.
    try {
      const adminTo = process.env.ORDER_NOTIFY_TO || "chanho@mtspace.coffee";
      const sa = (order.shipping_address as Record<string, unknown> | null) ?? {};
      const amountLabel = order.currency === "USD"
        ? `$${Number(order.grand_total).toLocaleString("en-US")}`
        : `${Number(order.grand_total).toLocaleString("ko-KR")}원`;
      const ra = await sendEmail(
        adminTo,
        `[MTSPACE COFFEE] 새 주문 ${order.order_no} · ${amountLabel}`,
        orderAdminNotifyHtml({
          order_no: order.order_no,
          email: order.email,
          grand_total: order.grand_total,
          currency: order.currency,
          shipping: sa as {
            recipient?: string; phone?: string; zipcode?: string; addr1?: string; addr2?: string; country?: string; shipping_label?: string;
          },
          items: ((order as { order_item?: { title_snapshot?: string | null; sku?: string | null; qty?: number | null; line_total?: number | null }[] }).order_item) ?? [],
        }),
      );
      console.log(`[order-admin-notify] order=${order.order_no} to=${adminTo}`, ra);
    } catch (e) {
      console.warn(`[order-admin-notify] send threw for order=${order.order_no}:`, (e as Error)?.message);
    }
  }
  return { ok: true, already: alreadyPaid, orderNo: order.order_no };
}
