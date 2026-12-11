import { HEARD_FROM, HEARD_FROM_KEYS } from "@/lib/attribution";

// D-186: "어떻게 알고 오셨나요" 선택 문항. 문의, 파트너 랜딩, 사업자 가입이 같이 쓴다. 선택은 필수가 아니다.
export default function HeardFromSelect({ className, locale = "ko" }: { className: string; locale?: "ko" | "en" }) {
  return (
    <label className="block text-sm">
      {locale === "en" ? "How did you hear about us?" : "어떻게 알고 오셨나요"}
      <select name="heard_from" className={className} defaultValue="">
        <option value="">{locale === "en" ? "Select" : "선택"}</option>
        {HEARD_FROM_KEYS.map((k) => <option key={k} value={k}>{HEARD_FROM[k][locale]}</option>)}
      </select>
    </label>
  );
}
