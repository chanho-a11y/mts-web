"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";

/**
 * 뒤로가기와 앞으로가기로 돌아온 화면을 서버 기준으로 다시 그린다 (D-182).
 *
 * 수정 저장은 일반 폼 POST(문서 전체 이동)라서, 뒤로가기로 돌아가면 브라우저 뒤로가기 캐시나
 * Next 라우터 캐시에 남은 저장 전 화면이 그대로 보였다. 그 화면에서 화살표(저장 후 이동)를
 * 누르면 옛 디자인으로 다시 저장되어 이미지가 실제로 되돌아갔다.
 */
let popped = false;
if (typeof window !== "undefined") window.addEventListener("popstate", () => (popped = true));

export function FreshOnReturn() {
  const router = useRouter();
  useEffect(() => {
    if (popped) {
      popped = false;
      router.refresh();
    }
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [router]);
  return null;
}
