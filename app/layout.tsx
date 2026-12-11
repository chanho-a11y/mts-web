import type { Metadata } from "next";
import { getStorefrontContext } from "@/lib/storefront";
import { createClient } from "@/lib/supabase/server";
import SiteHeader from "@/components/site-header";
import SiteFooter from "@/components/site-footer";
import PromoBanner from "@/components/promo-banner";
import { CartProvider } from "@/components/cart-provider";
import GoogleAnalytics from "@/components/google-analytics";
import MetaPixel from "@/components/meta-pixel";
import JsonLd from "@/components/json-ld";
import { organizationJsonLd, webSiteJsonLd, siteBaseUrl, DEFAULT_OG_IMAGE } from "@/lib/seo";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const { brand, locale } = await getStorefrontContext();
  const philosophy = locale === "en" ? brand.philosophy.en : brand.philosophy.ko;
  let favicon = "";
  try {
    const supabase = createClient();
    const { data: b } = await supabase.from("brand").select("id").eq("code", brand.code).maybeSingle();
    if (b) {
      const { data } = await supabase.from("site_setting").select("value").eq("brand_id", b.id).eq("key", "favicon_path").maybeSingle();
      favicon = data?.value ?? "";
    }
  } catch {}
  const base = siteBaseUrl();
  // 도메인 소유권 인증 메타태그 (env 설정 시에만 렌더 — 구글 서치콘솔/머천트 · 메타 커머스)
  const googleVerification = process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION;
  const fbVerification = process.env.NEXT_PUBLIC_FB_DOMAIN_VERIFICATION;
  const naverVerification = process.env.NEXT_PUBLIC_NAVER_SITE_VERIFICATION; // D-186 네이버 서치어드바이저 HTML 태그 인증
  const verification =
    googleVerification || fbVerification || naverVerification
      ? {
          verification: {
            ...(googleVerification ? { google: googleVerification } : {}),
            other: {
              ...(fbVerification ? { "facebook-domain-verification": fbVerification } : {}),
              ...(naverVerification ? { "naver-site-verification": naverVerification } : {}),
            },
          },
        }
      : {};
  return {
    metadataBase: new URL(base),
    ...verification,
    title: { default: `${brand.name} | everyday excellence`, template: `%s | ${brand.name}` },
    description: philosophy,
    // canonical 은 여기서 주지 않는다. layout 값은 자체 canonical 이 없는 모든 하위 페이지에 상속되어
    // 상품·정책·About 등이 홈을 원본으로 가리키게 된다(D-134). 각 페이지가 자기 경로를 지정한다.
    openGraph: {
      type: "website",
      siteName: brand.name,
      title: `${brand.name} | everyday excellence`,
      description: philosophy,
      locale: locale === "en" ? "en_US" : "ko_KR",
      url: base,
      images: [DEFAULT_OG_IMAGE],
    },
    twitter: { card: "summary_large_image", title: `${brand.name} | everyday excellence`, description: philosophy, images: [DEFAULT_OG_IMAGE] },
    ...(favicon ? { icons: { icon: favicon } } : {}),
  };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const { brand, locale } = await getStorefrontContext();

  let promo: string | null = null;
  let signedIn = false;
  let role: string | null = null;
  let userId: string | null = null;
  let cms: Record<string, string> = {};
  try {
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (user) {
      signedIn = true;
      userId = user.id;
      const { data: prof } = await supabase.from("profiles").select("role").eq("id", user.id).maybeSingle();
      role = prof?.role ?? "individual";
    }
    const { data } = await supabase
      .from("promotion")
      .select("banner_message,placements,is_active")
      .eq("is_active", true)
      .contains("placements", ["banner"])
      .not("banner_message", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    promo = data?.banner_message ?? null;

    const { data: b } = await supabase.from("brand").select("id").eq("code", brand.code).maybeSingle();
    if (b) {
      const { data: settings } = await supabase.from("site_setting").select("key,value").eq("brand_id", b.id);
      cms = Object.fromEntries((settings ?? []).map((r) => [r.key, r.value ?? ""]));
    }
  } catch {}

  // CMS 폰트/배경 → CSS 변수
  const cssVars: Record<string, string> = {};
  if (cms.font_family) cssVars["--font-family"] = cms.font_family;
  if (cms.letter_spacing) cssVars["--letter-spacing"] = `${cms.letter_spacing}px`;
  if (cms.line_height) cssVars["--line-height"] = String(Number(cms.line_height) / 100 || cms.line_height);
  if (cms.page_bg) cssVars["--page-bg"] = cms.page_bg;
  const bodyStyle: React.CSSProperties = {
    ...(cssVars as React.CSSProperties),
    fontFamily: cms.font_family || undefined,
    letterSpacing: cms.letter_spacing ? `${cms.letter_spacing}px` : undefined,
    lineHeight: cms.line_height ? Number(cms.line_height) / 100 : undefined,
    background: cms.page_bg || undefined,
  };

  return (
    <html lang={locale}>
      <body style={bodyStyle}>
        <JsonLd data={[organizationJsonLd(brand, locale), webSiteJsonLd(brand)]} />
        <GoogleAnalytics userId={userId} role={role} />
        <MetaPixel />
        <CartProvider>
          <PromoBanner message={promo} />
          <SiteHeader brand={brand} locale={locale} signedIn={signedIn} role={role} bg={cms.header_bg || undefined} logo={cms.logo_path || undefined} />
          {children}
          <SiteFooter brand={brand} locale={locale} bg={cms.footer_bg || undefined} phone={cms.store_phone || undefined} email={cms.store_email || undefined} />
        </CartProvider>
      </body>
    </html>
  );
}
