-- D-186 P4: 주간 마케팅 보고(Claude 작성) + 항목별 코멘트 + 개선점 실행 항목 (2026-12-11)
-- 앱은 표시와 코멘트, 실행 항목만. 분석과 글은 Claude 가 MCP 로 읽고 쓴다.
-- 관리자 화면은 세션(RLS, is_admin), MCP 는 mcp_reader + SECURITY DEFINER 함수 3개만.
-- 삭제 정책 없음(archived_at 보관).

CREATE TABLE IF NOT EXISTS public.mkt_report (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  week date NOT NULL CHECK (extract(isodow FROM week) = 1),   -- 보고 기준 주(월요일)
  title text NOT NULL,
  period_label text,
  summary text,
  body jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(body) = 'object'),
  src text NOT NULL DEFAULT 'claude',
  confirmed_at timestamptz,
  confirmed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS mkt_report_week_live ON public.mkt_report (week) WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS public.mkt_report_comment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES public.mkt_report(id),
  item_key text NOT NULL CHECK (length(item_key) <= 60),      -- summary, ch:insta, insta:i1, lead, next_plan, checks
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  author uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
CREATE INDEX IF NOT EXISTS mkt_report_comment_report_idx ON public.mkt_report_comment (report_id);

-- 개선점 실행 항목(D-186 결정 4: 자사몰 표). 사람이 고른 개선점만 들어온다(자동 등록 없음).
CREATE TABLE IF NOT EXISTS public.mkt_action (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES public.mkt_report(id),
  item_key text NOT NULL,                                       -- insta:i1
  title text NOT NULL CHECK (length(title) <= 300),
  detail text,
  priority text NOT NULL DEFAULT 'mid' CHECK (priority IN ('high','mid','low')),
  status text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','doing','done','dropped')),
  due date,
  done_at timestamptz,
  created_by uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mkt_action_item UNIQUE (report_id, item_key)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['mkt_report','mkt_report_comment','mkt_action'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated, public', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_all', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING ((SELECT public.is_admin())) WITH CHECK ((SELECT public.is_admin()))', t || '_admin_all', t);
  END LOOP;
END $$;

-- ── MCP 함수 3개(mcp_reader 전용) ───────────────────────────────────

-- 1) 보고 입력 원자료: 지표 행 + 리드 원자료(admin_lead_events 와 같은 SQL, 개인정보 없음)
CREATE OR REPLACE FUNCTION public.mcp_mkt_inputs(p_since date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'metrics', coalesce((SELECT jsonb_agg(jsonb_build_object('channel', m.channel, 'scope', m.scope, 'week', m.week, 'ref', m.ref,
        'metrics', m.metrics, 'src', m.src, 'note', m.note, 'updated_at', m.updated_at) ORDER BY m.week)
      FROM public.mkt_metric m WHERE m.archived_at IS NULL AND m.week >= p_since), '[]'::jsonb),
    'lead_events', coalesce((SELECT jsonb_agg(e) FROM (
        SELECT 'inquiry' AS kind, c.created_at AS at, c.acq_channel AS channel, c.acq_first->>'ch' AS first_channel, c.heard_from,
               NULL::timestamptz AS approved_at, NULL::timestamptz AS first_order_at
          FROM public.contact_message c
         WHERE c.type = 'wholesale' AND c.status <> 'duplicate' AND c.created_at >= p_since
        UNION ALL
        SELECT 'signup', b.created_at, a.signup_channel, a.first_channel, a.heard_from,
               CASE WHEN b.status::text = 'approved' THEN b.approved_at END,
               (SELECT min(o.placed_at) FROM public.orders o WHERE o.profile_id = b.profile_id
                  AND o.status::text IN ('paid','preparing','shipped','in_transit','delivered','partial_refunded'))
          FROM public.business_accounts b LEFT JOIN public.profile_attribution a ON a.profile_id = b.profile_id
         WHERE b.created_at >= p_since) e), '[]'::jsonb)
  );
$$;

-- 2) 보고 저장: 같은 주는 덮어쓰기, 대표가 확인한 보고는 p_overwrite 없이 덮지 않는다
CREATE OR REPLACE FUNCTION public.mcp_mkt_report_save(
  p_week date, p_title text, p_period_label text, p_summary text, p_body jsonb, p_overwrite boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.mkt_report;
BEGIN
  IF p_week IS NULL OR extract(isodow FROM p_week) <> 1 THEN RAISE EXCEPTION '보고 주는 월요일 날짜여야 합니다'; END IF;
  IF p_title IS NULL OR btrim(p_title) = '' OR length(p_title) > 200 THEN RAISE EXCEPTION '제목이 비었거나 너무 깁니다'; END IF;
  IF p_body IS NULL OR jsonb_typeof(p_body) <> 'object' THEN RAISE EXCEPTION 'body 는 객체여야 합니다'; END IF;
  SELECT * INTO r FROM public.mkt_report WHERE week = p_week AND archived_at IS NULL;
  IF FOUND THEN
    IF r.confirmed_at IS NOT NULL AND NOT coalesce(p_overwrite, false) THEN
      RAISE EXCEPTION '대표가 확인한 보고입니다. 덮어쓰려면 overwrite=true';
    END IF;
    UPDATE public.mkt_report SET title = p_title, period_label = p_period_label, summary = p_summary, body = p_body, updated_at = now()
     WHERE id = r.id RETURNING * INTO r;
    RETURN jsonb_build_object('id', r.id, 'week', r.week, 'created', false);
  END IF;
  INSERT INTO public.mkt_report (week, title, period_label, summary, body) VALUES (p_week, p_title, p_period_label, p_summary, p_body) RETURNING * INTO r;
  RETURN jsonb_build_object('id', r.id, 'week', r.week, 'created', true);
END $$;

-- 3) 보고 조회: p_week 없으면 목록(최근 p_limit), 있으면 상세(본문, 코멘트, 실행 항목 상태)
CREATE OR REPLACE FUNCTION public.mcp_mkt_reports(p_week date DEFAULT NULL, p_limit int DEFAULT 8)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN p_week IS NULL THEN
    coalesce((SELECT jsonb_agg(x) FROM (
      SELECT r.week, r.title, r.confirmed_at IS NOT NULL AS confirmed, r.updated_at,
             (SELECT count(*) FROM public.mkt_report_comment c WHERE c.report_id = r.id AND c.archived_at IS NULL) AS comments,
             (SELECT jsonb_object_agg(a.status, n) FROM (SELECT status, count(*) n FROM public.mkt_action WHERE report_id = r.id GROUP BY 1) a) AS actions
        FROM public.mkt_report r WHERE r.archived_at IS NULL ORDER BY r.week DESC LIMIT least(coalesce(p_limit, 8), 52)) x), '[]'::jsonb)
  ELSE
    (SELECT jsonb_build_object('week', r.week, 'title', r.title, 'period_label', r.period_label, 'summary', r.summary, 'body', r.body,
        'confirmed', r.confirmed_at IS NOT NULL,
        'comments', coalesce((SELECT jsonb_agg(jsonb_build_object('item_key', c.item_key, 'body', c.body, 'at', c.created_at) ORDER BY c.created_at)
            FROM public.mkt_report_comment c WHERE c.report_id = r.id AND c.archived_at IS NULL), '[]'::jsonb),
        'actions', coalesce((SELECT jsonb_agg(jsonb_build_object('item_key', a.item_key, 'title', a.title, 'status', a.status, 'due', a.due, 'done_at', a.done_at))
            FROM public.mkt_action a WHERE a.report_id = r.id), '[]'::jsonb))
       FROM public.mkt_report r WHERE r.week = p_week AND r.archived_at IS NULL)
  END;
$$;

REVOKE EXECUTE ON FUNCTION public.mcp_mkt_inputs(date) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.mcp_mkt_report_save(date, text, text, text, jsonb, boolean) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.mcp_mkt_reports(date, int) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_mkt_inputs(date) TO mcp_reader;
GRANT EXECUTE ON FUNCTION public.mcp_mkt_report_save(date, text, text, text, jsonb, boolean) TO mcp_reader;
GRANT EXECUTE ON FUNCTION public.mcp_mkt_reports(date, int) TO mcp_reader;
