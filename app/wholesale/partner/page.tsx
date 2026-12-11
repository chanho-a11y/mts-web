import type { Metadata } from "next";
import PartnerLeadForm from "@/components/partner-lead-form";

// 광고 전용 납품 랜딩(D-185). 검색용 /wholesale(D-168)과 분리해 광고 유입만 따로 본다.
// ?v=a 브랜드 기준(시안 5), ?v=b 오픈 세팅(시안 1), ?v=c 작은 카페(시안 2). 문구 규칙 D-147, D-167: 지역명, 요일, 용량, 긴 줄표, 가운뎃점 금지.
export const metadata: Metadata = {
  title: "카페 원두 납품 상담",
  robots: { index: false, follow: false },
};

const HERO = {
  a: { h1: "매일 쓰는 원두를, 매일 같은 기준으로", sub: "MTSPACE COFFEE는 에티오피아 베이스 블렌드와 라이트 로스트 싱글 오리진을 카페에 납품합니다" },
  b: { h1: "원두를 고르는 날, 세팅까지 같이 갑니다", sub: "바리스타 컴페티터가 직접 로스팅하고, 매장 레시피와 바리스타 교육까지 함께 맞춥니다" },
  c: { h1: "작은 카페도, 같은 기준으로", sub: "소량 주문으로 시작해도 원두 선택, 기준 레시피, 교육은 그대로 갑니다" },
} as const;

const POINTS = [
  { t: "대표가 직접 로스팅합니다", d: "바리스타 컴페티터 홍찬호가 로스팅과 품질을 직접 봅니다. 대회 입상 14회를 기록했습니다." },
  { t: "배합 비율을 공개합니다", d: "모든 블렌드는 에티오피아 생두가 베이스입니다. 라이트든 다크든, 캐릭터는 에티오피아." },
  { t: "매장에 찾아가 맞춥니다", d: "대표가 전국 매장에 찾아가 그라인더와 기준 레시피를 맞추고, 바리스타 교육을 합니다." },
  { t: "소량으로 시작해도 됩니다", d: "작은 카페도 납품을 받을 수 있습니다. 발주량과 주기는 상담에서 매장에 맞춰 정합니다." },
];

const STEPS = [
  "아래 양식으로 매장 정보를 남깁니다.",
  "대표가 직접 연락해 메뉴와 원두 고민을 듣습니다.",
  "매장에 맞는 원두와 기준 레시피를 함께 정합니다.",
  "사업자 가입 후 등급별 도매가로 주문합니다.",
];

export default function PartnerLandingPage({ searchParams }: { searchParams?: { v?: string } }) {
  const v = searchParams?.v;
  const variant = v === "b" || v === "c" ? v : "a";
  const hero = HERO[variant];
  return (
    <main className="mx-auto max-w-3xl px-4 py-12">
      <p className="text-[10px] uppercase tracking-[0.2em] text-inkSoft">WHOLESALE FOR CAFES</p>
      <h1 className="mt-2 font-serif text-3xl font-bold text-ink md:text-4xl">{hero.h1}</h1>
      <p className="mt-3 text-lg text-ink/80">{hero.sub}</p>
      <a href="#lead" className="mt-6 inline-block rounded-card bg-ink px-6 py-3 text-sm font-semibold text-oat hover:bg-[#4A443A]">납품 상담 신청</a>

      <dl className="mt-12 grid gap-4 md:grid-cols-2">
        {POINTS.map((p) => (
          <div key={p.t} className="rounded-card border border-line bg-oatLight p-5">
            <dt className="font-semibold text-ink">{p.t}</dt>
            <dd className="mt-2 text-[14px] leading-relaxed text-inkSoft">{p.d}</dd>
          </div>
        ))}
      </dl>

      <section className="mt-12">
        <h2 className="font-serif text-xl font-bold text-ink">진행 순서</h2>
        <ol className="mt-5 space-y-3">
          {STEPS.map((s, i) => (
            <li key={s} className="flex gap-3 text-[15px] text-ink/90">
              <span className="font-mono text-sm text-inkSoft">{String(i + 1).padStart(2, "0")}</span>
              <span>{s}</span>
            </li>
          ))}
        </ol>
      </section>

      <section id="lead" className="mt-12 scroll-mt-20 rounded-card border border-line bg-paper p-6">
        <h2 className="font-serif text-xl font-bold text-ink">납품 상담 신청</h2>
        <p className="mt-2 text-[14px] text-inkSoft">남겨 주신 내용을 보고 대표가 1영업일 안에 직접 연락드립니다.</p>
        <PartnerLeadForm variant={variant} />
      </section>
    </main>
  );
}
