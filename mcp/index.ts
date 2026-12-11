/**
 * COMMERCE MCP — 툴 등록 진입점.
 *
 * 이 디렉터리는 장차 사설 패키지 @<scope>/commerce-mcp 로 추출된다.
 * app/ · lib/ · components/ 를 import 하지 않는다(mcp/README.md 의 경계 규칙).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config";
import { createDb, McpSetupError } from "./db";
import { resolveIdentity, McpAuthError } from "./auth";
import { makeAudit } from "./policy";
import type { ToolContext } from "./types";

import { getShopInfo, getSchema } from "./tools/context";
import {
  searchProducts,
  getProduct,
  getInventory,
  proposeProductUpdate,
  draftProduct,
  listProductChanges,
} from "./tools/catalog";
import { resolvePrice, listPriceOverrides } from "./tools/pricing";
import { searchOrders, getOrder } from "./tools/orders";
import { searchCustomers, getCustomer } from "./tools/customers";
import { getBrandTokens, searchContent, getPost, draftPost, attachCover } from "./tools/content";
import { createImage } from "./tools/assets";
import { socialDraftPost, socialGetPost, socialListPosts } from "./tools/social";
import { runReport } from "./tools/reports";
import { mktReportData, mktReportSave, mktReports } from "./tools/mkt";

const TOOLS = [
  getShopInfo,
  getSchema,
  searchProducts,
  getProduct,
  getInventory,
  resolvePrice,
  listPriceOverrides,
  searchOrders,
  getOrder,
  searchCustomers,
  getCustomer,
  runReport,
  // 주간 마케팅 보고(D-186 P4): 읽기 2종 + 보고 저장(관리자 화면 게시만, 다른 데이터는 못 바꾼다)
  mktReportData,
  mktReports,
  mktReportSave,
  getBrandTokens,
  searchContent,
  getPost,
  listProductChanges,
  // ── 쓰기 툴 2종. 둘 다 라이브를 직접 바꾸지 못한다 ──
  // 블로그: 초안(draft)만 저장. 발행·발행글 수정·삭제 불가(tools/content.ts 머리말)
  draftPost,
  // 상품: 제안만 등록. 반영은 관리자가 /admin/products/changes 에서 한다(tools/catalog.ts 머리말)
  proposeProductUpdate,
  // 상품: 신규는 draft 로만 생성. 발행은 관리자가 한다(D-121, tools/catalog.ts 머리말)
  draftProduct,
  // 자산: mcp/ 프리픽스 안에 커버 이미지만 만든다. 덮어쓰기·삭제 불가(tools/assets.ts 머리말)
  createImage,
  // 블로그: 기존 초안에 커버만 부착. 본문을 건드리지 않는다(D-108 — draft_post 재저장은 본문을 바꾼다)
  attachCover,
  // 인스타그램(D-135): 초안만 저장. 승인(scheduled)은 /admin/social 에서 사람이, 발행은 워커가(tools/social.ts 머리말)
  socialDraftPost,
  socialGetPost,
  socialListPosts,
];

export { McpSetupError, McpAuthError };
export type { ToolContext };

/** AsyncLocalStorage 에 담는 요청 단위 컨테이너 */
export interface ToolContextRef {
  ctx: ToolContext;
}

/**
 * 요청 1건에 대한 실행 컨텍스트를 만든다.
 *
 * 라우트가 요청 진입 시점에 한 번 호출한다(툴 호출 시점이 아니다).
 * 그래야 인증 실패가 툴 에러가 아니라 HTTP 401 로 나가고,
 * 토큰 없는 tools/list 로 툴 표면이 열람되지 않는다.
 */
export async function createContext(req: Request): Promise<ToolContext> {
  const { db, storage, mode } = await createDb();
  const identity = await resolveIdentity(req, db);
  const config = await loadConfig(db);
  if (mode === "fallback") {
    console.warn(`[mcp] fallback 모드 요청 — token=${identity.tokenName}`);
  }
  // 렌더러는 동적 import — render.ts 만 next/og 에 결합돼 있어서,
  // 스모크 하네스(가짜 렌더러 주입)와 패키지 추출이 next 없이 성립한다.
  const render: ToolContext["render"] = async (spec) => {
    const mod = await import("./render");
    if (spec.template === "signature-cover") return mod.renderCover(spec.fields, spec.tokens);
    return mod.renderSocial(spec.template, spec.fields, spec.tokens);
  };
  return { config, identity, db, storage, render, audit: makeAudit(db, identity) };
}

/**
 * 툴을 서버에 등록한다.
 * getContext 는 이미 인증을 통과한 컨텍스트를 반환해야 한다.
 */
export function registerTools(server: McpServer, getContext: () => ToolContext): void {
  for (const tool of TOOLS) {
    server.registerTool(tool.name, tool.config as never, (async (args: never) =>
      tool.handler(args as never, getContext())) as never);
  }
}

export const TOOL_NAMES = TOOLS.map((t) => t.name);
