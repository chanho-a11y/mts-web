"use client";
import { useRef, useState } from "react";
import { submitContactAction } from "@/app/contact/actions";
import HeardFromSelect from "@/components/heard-from-select";

// 광고 랜딩 문의 양식(D-185). 기존 문의 접수(contact_message, 메일 알림, 중복 가드)를 그대로 쓰고,
// 매장 정보와 유입 출처는 본문에 줄글로 붙인다. 성과는 GA4(lp_form_start, generate_lead)와 Meta Lead 로 본다.
// D-186: 유입 경로(쿠키)와 "어떻게 알고 오셨나요"는 contact_message 칸으로 저장된다. 본문의 [유입] 줄은 사람이 읽는 용도.

type Track = (...args: unknown[]) => void;
const USAGE = ["아직 모름", "10kg 미만", "10kg 이상 30kg 미만", "30kg 이상 60kg 미만", "60kg 이상"];
const KINDS = ["운영 중인 카페", "오픈 준비 중", "프랜차이즈 본사", "오피스, 기타"];

function track(ga: string, params: Record<string, string>, fbLead = false) {
  try {
    const w = window as unknown as { gtag?: Track; fbq?: Track };
    w.gtag?.("event", ga, params);
    if (fbLead) w.fbq?.("track", "Lead", { content_name: `wholesale_partner_${params.variant}` });
  } catch {
    // 계측 실패가 접수를 막으면 안 된다
  }
}

export default function PartnerLeadForm({ variant }: { variant: "a" | "b" | "c" }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const started = useRef(false);
  const inFlight = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const input = "mt-1 w-full rounded border border-line px-3 py-2 text-sm";
  const params = { lp: "wholesale_partner", variant };

  function onStart() {
    if (started.current) return;
    started.current = true;
    track("lp_form_start", params);
  }

  async function submit(fd: FormData) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try {
      const q = new URLSearchParams(window.location.search);
      const src = ["utm_source", "utm_medium", "utm_campaign", "utm_content"].map((k) => `${k}=${q.get(k) || "-"}`).join(", ");
      const lines = [
        `매장명: ${fd.get("store") || "-"}`,
        `업종: ${fd.get("kind") || "-"}`,
        `월 원두 사용량: ${fd.get("usage") || "-"}`,
        `지역: ${fd.get("area") || "-"}`,
        `고민: ${fd.get("note") || "-"}`,
        "",
        `[유입] /wholesale/partner v=${variant}, ${src}`,
      ];
      fd.set("type", "wholesale");
      fd.set("name", `${fd.get("person") || ""} (${fd.get("store") || ""})`.trim());
      fd.set("message", lines.join("\n"));
      const r = await submitContactAction(fd);
      setMsg(r.message);
      if (r.ok) {
        // ponytail: 허니팟, 중복 차단도 ok 를 돌려주므로 드물게 Lead 가 한 번 더 잡힐 수 있다
        track("generate_lead", params, true);
        formRef.current?.reset();
      }
    } catch {
      setMsg("전송에 실패했습니다. 잠시 후 다시 시도해주세요.");
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <>
      {msg && <p className="mt-4 rounded bg-neutral-100 p-3 text-sm">{msg}</p>}
      <form ref={formRef} action={submit} onFocus={onStart} className="mt-5 space-y-4">
        <input type="text" name="company_url" tabIndex={-1} autoComplete="off" aria-hidden="true" className="hidden" />
        <label className="block text-sm">매장명 *<input name="store" required maxLength={100} className={input} /></label>
        <label className="block text-sm">담당자 이름<input name="person" maxLength={50} className={input} /></label>
        <label className="block text-sm">연락처 *<input type="tel" name="phone" required maxLength={40} className={input} /></label>
        <label className="block text-sm">이메일 *<input type="email" name="email" required className={input} /></label>
        <label className="block text-sm">업종
          <select name="kind" className={input} defaultValue={variant === "b" ? KINDS[1] : KINDS[0]}>
            {KINDS.map((k) => <option key={k}>{k}</option>)}
          </select>
        </label>
        <label className="block text-sm">월 원두 사용량
          <select name="usage" className={input} defaultValue={USAGE[0]}>
            {USAGE.map((u) => <option key={u}>{u}</option>)}
          </select>
        </label>
        <label className="block text-sm">매장 지역 (시, 구)<input name="area" maxLength={60} className={input} /></label>
        <label className="block text-sm">지금 쓰는 원두나 고민<textarea name="note" rows={4} maxLength={2000} className={input} /></label>
        <HeardFromSelect className={input} />
        <button type="submit" disabled={pending} aria-busy={pending} className="w-full rounded-full bg-black py-3 text-sm text-white disabled:cursor-not-allowed disabled:opacity-50">
          {pending ? "보내는 중..." : "상담 신청하기"}
        </button>
      </form>
    </>
  );
}
