-- D-186 P1: 마케팅 지표 단일 표(mkt_metric) + B2B 리드 원자료 함수 (2026-12-11)
-- 계산 규칙은 lib/mkt-rules.ts. 리드(lead)는 저장하지 않고 원본 표에서 계산한다.
-- 칸 이름은 values 가 SQL 예약어라 metrics 로 둔다.

CREATE TABLE IF NOT EXISTS public.mkt_metric (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel text NOT NULL CHECK (channel IN ('web','content','ai','insta','gsearch','nblog','nsearch','email','ad')),
  scope text NOT NULL CHECK (scope IN ('week','content','src')),
  week date NOT NULL CHECK (extract(isodow FROM week) = 1),   -- 월요일(KST 주)
  ref text NOT NULL DEFAULT '',          -- week: '' / content: 발행물 키 / src: 종류(source, landing, query ...)
  ref_label text,
  url text,
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metrics) = 'object'),
  src text NOT NULL CHECK (src IN ('ga4','gsc','ig','meta','resend','csv','manual','browser')),
  note text,
  created_by uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CONSTRAINT mkt_metric_key UNIQUE (channel, scope, week, ref, src)
);
CREATE INDEX IF NOT EXISTS mkt_metric_ch_week_idx ON public.mkt_metric (channel, scope, week DESC);

ALTER TABLE public.mkt_metric ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mkt_metric FROM anon, authenticated, public;
GRANT SELECT, INSERT, UPDATE ON public.mkt_metric TO authenticated;   -- 삭제 없음(archived_at 로 보관)

DROP POLICY IF EXISTS mkt_metric_admin_read ON public.mkt_metric;
CREATE POLICY mkt_metric_admin_read ON public.mkt_metric FOR SELECT TO authenticated USING ((SELECT public.is_admin()));
DROP POLICY IF EXISTS mkt_metric_admin_insert ON public.mkt_metric;
CREATE POLICY mkt_metric_admin_insert ON public.mkt_metric FOR INSERT TO authenticated WITH CHECK ((SELECT public.is_admin()));
DROP POLICY IF EXISTS mkt_metric_admin_update ON public.mkt_metric;
CREATE POLICY mkt_metric_admin_update ON public.mkt_metric FOR UPDATE TO authenticated
  USING ((SELECT public.is_admin())) WITH CHECK ((SELECT public.is_admin()));

-- B2B 리드 원자료: 납품문의 + 사업자 가입(승인, 첫 발주 시각 포함). 주 집계와 채널 판정은 lib/mkt-rules.ts leadWeekRows.
-- 매출 상태 목록은 lib/analytics.ts REVENUE_STATUSES 와 같아야 한다(mcp_revenue_statuses 는 authenticated 에 EXECUTE 없음).
CREATE OR REPLACE FUNCTION public.admin_lead_events(p_from timestamptz, p_to timestamptz)
RETURNS TABLE (kind text, at timestamptz, channel text, first_channel text, heard_from text,
               approved_at timestamptz, first_order_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT 'inquiry'::text, c.created_at, c.acq_channel, c.acq_first->>'ch', c.heard_from, NULL::timestamptz, NULL::timestamptz
    FROM public.contact_message c
   WHERE c.type = 'wholesale' AND c.status <> 'duplicate' AND c.created_at >= p_from AND c.created_at < p_to
  UNION ALL
  SELECT 'signup'::text, b.created_at, a.signup_channel, a.first_channel, a.heard_from,
         CASE WHEN b.status::text = 'approved' THEN b.approved_at END,
         (SELECT min(o.placed_at) FROM public.orders o
           WHERE o.profile_id = b.profile_id
             AND o.status::text IN ('paid','preparing','shipped','in_transit','delivered','partial_refunded'))
    FROM public.business_accounts b
    LEFT JOIN public.profile_attribution a ON a.profile_id = b.profile_id
   WHERE b.created_at >= p_from AND b.created_at < p_to;
END $$;

REVOKE ALL ON FUNCTION public.admin_lead_events(timestamptz, timestamptz) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.admin_lead_events(timestamptz, timestamptz) TO authenticated;
