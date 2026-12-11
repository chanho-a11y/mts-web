-- D-186 P0: 납품문의 유입 경로 저장 + "어떻게 알고 오셨나요" 문항 (2026-12-11)
-- 적용: 맥 배포 대행기 ACTION=migrate (D-155). 되돌리기는 아래 ROLLBACK 주석 참고.

-- 1) 문의: 유입 칸(가입, 주문과 같은 형태, D-154) + 고객 선택
ALTER TABLE public.contact_message
  ADD COLUMN IF NOT EXISTS acq_channel text,
  ADD COLUMN IF NOT EXISTS acq_first jsonb,
  ADD COLUMN IF NOT EXISTS acq_last jsonb,
  ADD COLUMN IF NOT EXISTS heard_from text;

-- 2) 가입: 고객 선택
ALTER TABLE public.profile_attribution
  ADD COLUMN IF NOT EXISTS heard_from text;

-- 값 목록은 lib/attribution.ts HEARD_FROM 키와 같아야 한다
ALTER TABLE public.contact_message DROP CONSTRAINT IF EXISTS contact_message_heard_from_chk;
ALTER TABLE public.contact_message ADD CONSTRAINT contact_message_heard_from_chk CHECK (
  heard_from IS NULL OR heard_from IN ('naver_search','google_search','instagram','naver_blog','ai','referral','ad','visit','other'));
ALTER TABLE public.profile_attribution DROP CONSTRAINT IF EXISTS profile_attribution_heard_from_chk;
ALTER TABLE public.profile_attribution ADD CONSTRAINT profile_attribution_heard_from_chk CHECK (
  heard_from IS NULL OR heard_from IN ('naver_search','google_search','instagram','naver_blog','ai','referral','ad','visit','other'));

-- 3) 익명 REST INSERT 로 유입 칸을 위조하지 못하게 한다. 서버(service-role)와 관리자만 남는다.
CREATE OR REPLACE FUNCTION public.contact_message_insert_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_admin() THEN
    NEW.status := 'new';
    NEW.handled_at := NULL;
    NEW.handled_by := NULL;
    NEW.admin_note := NULL;
    IF coalesce(auth.role(), '') <> 'service_role' THEN
      NEW.acq_channel := NULL;
      NEW.acq_first := NULL;
      NEW.acq_last := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- 4) 주간 집계용 (P1 에서 유형별 주 단위로 읽는다)
CREATE INDEX IF NOT EXISTS contact_message_type_created_idx
  ON public.contact_message (type, created_at);

-- ROLLBACK (필요할 때만):
-- 가드 함수를 docs/contact-inbox-20261113.sql 의 정의로 되돌리고,
-- ALTER TABLE ... DROP CONSTRAINT ..._heard_from_chk; DROP INDEX contact_message_type_created_idx;
-- 칸은 남겨도 무해하다(삭제는 대표 승인 후).
