/**
 * 인스타그램 발행 워커 (D-137).
 *
 * social_post 에서 status='scheduled' 이고 scheduled_at 이 지난 행을 한 건씩 집어
 * Instagram Graph API(Instagram Login 경로, graph.instagram.com)로 발행한다.
 *
 * 경계:
 *   - 이 모듈은 mcp/ 를 import 하지 않는다(mcp/ 는 app·lib 를 모르므로 반대 방향도 막는다).
 *   - 상태 전이는 scheduled → published | failed 두 가지만. draft·scheduled 로 가는 전이는 관리자 화면만.
 *   - 토큰은 환경변수(초기값·재발급값)와 mcp_config(갱신값)에서만 읽고 어떤 응답·로그에도 쓰지 않는다.
 *
 * 멱등성: ig_media_id 가 이미 있으면 다시 발행하지 않는다. 같은 건을 두 워커가 집지 않도록
 * 선점(claim)은 조건부 UPDATE 로 한다(for update skip locked 는 PostgREST 에서 못 쓴다).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const BRAND = "mtspace" as const;
const API_VERSION = process.env.IG_API_VERSION || "v21.0";
const GRAPH = `https://graph.instagram.com/${API_VERSION}`;

/** 컨테이너 처리 대기 상한. 실측 10초 안(2026-10-07). 함수 60초 상한 안에서 끊어야 하므로 35초. */
const CONTAINER_WAIT_MS = 35_000;
const POLL_MS = 4_000;
/** Graph API 요청 1건 상한. 넘기면 일시 오류로 보고 재시도 큐로 보낸다. */
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * media_publish 가 "Media ID is not available"(code 9007, subcode 2207027)로 거절될 때의 재시도 간격(ms).
 * 캐러셀 부모 컨테이너는 생성 직후 status_code 가 곧바로 FINISHED 로 나오지만 실제로는 아직 발행 준비가
 * 안 된 경우가 있다(2026-10-15 실측: 부모 생성 112ms 뒤 FINISHED, 곧바로 publish 400). Meta 권장대로 잠시 기다렸다 다시 부른다.
 */
const PUBLISH_RETRY_MS = [3_000, 5_000, 8_000];
/** 캐러셀 부모 컨테이너 생성 뒤 첫 상태 조회 전 최소 대기 */
const PARENT_SETTLE_MS = 3_000;

function log(step: string, started: number, extra = "") {
  console.log(`[social] ${step} ${Date.now() - started}ms${extra ? " " + extra : ""}`);
}
/** 재시도 간격(분). 3회 뒤 failed. */
const RETRY_MINUTES = [2, 8, 32];

export interface MediaItem {
  url: string;
  alt?: string | null;
}

export interface SocialPostRow {
  id: string;
  slug: string;
  kind: "image" | "carousel";
  caption: string;
  hashtags: string[];
  media: MediaItem[];
  status: string;
  scheduled_at: string | null;
  ig_media_id: string | null;
  retry_count: number;
  /** 공동 작업자 인스타그램 사용자명(@ 없이, 최대 3). D-145 */
  collaborators?: string[] | null;
}

export interface PublishOutcome {
  slug: string;
  result: "published" | "failed" | "retry" | "skipped" | "quota";
  detail?: string;
  permalink?: string;
}

/* ── 토큰 ──────────────────────────────────────────────────────────── */

/**
 * D-177 (2026-12-06): 토큰 수명을 '발급 시각 추정'이 아니라 Meta 가 돌려준 실제 만료 시각으로 관리한다.
 *
 * 이전 방식은 환경변수 토큰을 DB 에 처음 복사한 순간을 발급 시각으로 적었다. 10/7 에 받은 토큰이
 * 10/31 에 다시 복사되면서 나이가 24일 어리게 계산됐고, 50일 갱신 조건에 닿기 전에 실제 60일 만료가
 * 와서 12/6 워커가 멈췄다.
 *
 * 지금 방식:
 *   - 만료 시각을 모르거나 남은 기간이 REFRESH_WHEN_DAYS_LEFT 보다 짧으면 갱신한다.
 *     환경변수에서 들여온 토큰은 만료 시각을 모르므로 첫 실행에서 바로 갱신해 실제 만료 시각을 얻는다.
 *   - 갱신 시도는 REFRESH_ATTEMPT_GAP_H 시간에 한 번만 한다(5분 크론이 Meta 와 메일함을 두드리지 않게).
 *   - 환경변수 토큰이 바뀌면(사람이 재발급해 교체) DB 토큰보다 그것을 우선해 다시 들여온다.
 *     그래서 재발급 뒤에는 Vercel 환경변수만 바꾸고 재배포하면 된다(mcp_config 를 손댈 필요 없음).
 */
const REFRESH_WHEN_DAYS_LEFT = 30;
const REFRESH_ATTEMPT_GAP_H = 12;

const K = {
  token: `ig_token_${BRAND}`,
  issued: `ig_token_issued_${BRAND}`,
  expires: `ig_token_expires_${BRAND}`,
  attempt: `ig_token_refresh_attempt_${BRAND}`,
  envHash: `ig_token_env_hash_${BRAND}`,
} as const;

interface TokenState {
  token: string;
  issuedAt: Date;
  /** Meta 가 알려 준 만료 시각. 모르면 null(→ 다음 실행에서 갱신해 알아낸다). */
  expiresAt: Date | null;
  lastAttemptAt: Date | null;
  source: "db" | "env";
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function toDate(v: string | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * 토큰 읽기. 우선순위: (바뀐) 환경변수 → mcp_config.ig_token_<brand> → 환경변수.
 * 환경변수에서 읽은 경우 DB 에 복사해 두어 이후 갱신이 DB 에서만 일어나게 한다.
 */
export async function loadToken(db: SupabaseClient): Promise<TokenState | null> {
  const { data } = await db.from("mcp_config").select("key,value").in("key", Object.values(K));
  const map = new Map((data ?? []).map((r: { key: string; value: string }) => [r.key, r.value]));
  const dbToken = (map.get(K.token) ?? "").trim();
  const envToken = (process.env[`IG_ACCESS_TOKEN_${BRAND.toUpperCase()}`] ?? "").trim();
  const envHash = envToken ? await sha256Hex(envToken) : "";
  const envChanged = !!envToken && envHash !== (map.get(K.envHash) ?? "");

  if (dbToken && dbToken !== "env" && !envChanged) {
    return {
      token: dbToken,
      issuedAt: toDate(map.get(K.issued)) ?? new Date(0),
      expiresAt: toDate(map.get(K.expires)),
      lastAttemptAt: toDate(map.get(K.attempt)),
      source: "db",
    };
  }
  if (!envToken) return dbToken && dbToken !== "env"
    ? { token: dbToken, issuedAt: toDate(map.get(K.issued)) ?? new Date(0), expiresAt: toDate(map.get(K.expires)), lastAttemptAt: toDate(map.get(K.attempt)), source: "db" }
    : null;

  // 새 환경변수 토큰을 들여온다. 발급 시각·만료 시각은 모르므로 비워 두고, 바로 갱신 대상으로 만든다.
  const now = new Date();
  await db.from("mcp_config").upsert(
    [
      { key: K.token, value: envToken, note: "Instagram 장기 토큰. 워커가 만료 30일 전부터 갱신. 절대 MCP 로 노출하지 않는다." },
      { key: K.issued, value: now.toISOString(), note: "DB 에 들여오거나 마지막으로 갱신한 시각" },
      { key: K.expires, value: "", note: "Meta 가 돌려준 만료 시각(갱신 응답 expires_in 기준). 비어 있으면 다음 실행에서 갱신" },
      { key: K.attempt, value: "", note: "마지막 갱신 시도 시각(12시간 간격 제한)" },
      { key: K.envHash, value: envHash, note: "들여온 환경변수 토큰의 sha256. 바뀌면 새로 들여온다" },
    ],
    { onConflict: "key" },
  );
  return { token: envToken, issuedAt: now, expiresAt: null, lastAttemptAt: null, source: "env" };
}

/** 남은 기간(일). 모르면 null. */
export function tokenDaysLeft(state: TokenState): number | null {
  return state.expiresAt ? (state.expiresAt.getTime() - Date.now()) / 86_400_000 : null;
}

/**
 * 만료 30일 전이거나 만료 시각을 모르면 갱신. 시도는 12시간에 한 번.
 * 실패하면 TokenError 를 던지지만, 호출부는 기존 토큰으로 계속 간다(만료 전까지).
 * 반환값 refreshed=false 는 '갱신할 때가 아니었거나 간격 제한에 걸림'.
 */
export async function refreshTokenIfDue(
  db: SupabaseClient,
  state: TokenState,
): Promise<TokenState & { refreshed?: boolean }> {
  const left = tokenDaysLeft(state);
  if (left !== null && left > REFRESH_WHEN_DAYS_LEFT) return state;
  if (state.lastAttemptAt && Date.now() - state.lastAttemptAt.getTime() < REFRESH_ATTEMPT_GAP_H * 3_600_000) {
    return state;
  }

  const now = new Date();
  await db.from("mcp_config").upsert([{ key: K.attempt, value: now.toISOString() }], { onConflict: "key" });

  const url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(state.token)}`;
  const res = await fetch(url, { cache: "no-store" });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: { message?: string };
  };
  if (!res.ok || !body.access_token) {
    throw new TokenError(`토큰 갱신 실패: ${body.error?.message ?? `http_${res.status}`}`);
  }
  const expiresAt = new Date(now.getTime() + Number(body.expires_in ?? 60 * 86_400) * 1000);
  await db.from("mcp_config").upsert(
    [
      { key: K.token, value: body.access_token },
      { key: K.issued, value: now.toISOString() },
      { key: K.expires, value: expiresAt.toISOString() },
    ],
    { onConflict: "key" },
  );
  return { token: body.access_token, issuedAt: now, expiresAt, lastAttemptAt: now, source: "db", refreshed: true };
}

export class TokenError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "TokenError";
  }
}

/* ── Graph API ─────────────────────────────────────────────────────── */

interface GraphError {
  message?: string;
  code?: number;
  error_subcode?: number;
  type?: string;
}

async function graph<T>(path: string, token: string, init?: { method?: "GET" | "POST"; params?: Record<string, string> }): Promise<T> {
  const params = new URLSearchParams({ ...(init?.params ?? {}), access_token: token });
  const method = init?.method ?? "GET";
  const url = method === "GET" ? `${GRAPH}${path}?${params}` : `${GRAPH}${path}`;
  const t0 = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      body: method === "GET" ? undefined : params,
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    log(`graph ${method} ${path.replace(/\d{6,}/g, "<id>")} aborted`, t0, (e as Error)?.name ?? "");
    throw new GraphApiError(`Graph 요청 시간 초과(${REQUEST_TIMEOUT_MS / 1000}초): ${method} ${path.replace(/\d{6,}/g, "<id>")}`, undefined, 504);
  }
  const body = (await res.json().catch(() => ({}))) as T & { error?: GraphError };
  log(`graph ${method} ${path.replace(/\d{6,}/g, "<id>")}`, t0, `http=${res.status}`);
  if (!res.ok || body.error) {
    const e = body.error ?? {};
    const err = new GraphApiError(e.message ?? `http_${res.status}`, e.code, res.status, e.error_subcode);
    throw err;
  }
  return body;
}

export class GraphApiError extends Error {
  constructor(msg: string, readonly code?: number, readonly http?: number, readonly subcode?: number) {
    super(msg);
    this.name = "GraphApiError";
  }
  /** 190 = 토큰 무효. 4 = 앱 호출 한도, 17/32 = 사용자 호출 한도. 5xx = 일시 장애. 9007 = 미디어 아직 준비 안 됨 */
  get isTokenError() { return this.code === 190; }
  /** media_publish 시점에 컨테이너가 아직 발행 준비가 안 됨(9007 / 2207027) */
  get isMediaNotReady() { return this.code === 9007 || this.subcode === 2207027 || /media id is not available/i.test(this.message); }
  get isTransient() { return (this.http ?? 0) >= 500 || this.code === 4 || this.code === 17 || this.code === 32 || this.isMediaNotReady; }
}

/** 공동 작업자 목록 정리. @ 제거, 형식 검사, 중복 제거, 최대 3. D-145 */
export function cleanCollaborators(list: string[] | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of list ?? []) {
    const u = String(raw ?? "").trim().replace(/^@/, "");
    if (/^[A-Za-z0-9._]{1,30}$/.test(u) && !out.includes(u)) out.push(u);
  }
  return out.slice(0, 3);
}

/**
 * 공동 작업자를 붙여 컨테이너(단일 이미지 또는 캐러셀 부모)를 만든다.
 * 공동 작업자 파라미터 때문에 거절되면 글 자체가 실패하지 않도록, 일시 오류와 토큰 오류가 아닌 경우에 한해
 * 공동 작업자 없이 한 번 더 만든다. 그때 dropped 에 사유를 돌려준다(발행 뒤 failure_reason 에 메모로 남긴다).
 */
async function createContainer(
  igUserId: string,
  token: string,
  params: Record<string, string>,
  collaborators: string[],
  slug: string,
): Promise<{ id: string; dropped: string | null }> {
  if (collaborators.length === 0) {
    const c = await graph<{ id: string }>(`/${igUserId}/media`, token, { method: "POST", params });
    return { id: c.id, dropped: null };
  }
  try {
    const c = await graph<{ id: string }>(`/${igUserId}/media`, token, {
      method: "POST",
      params: { ...params, collaborators: JSON.stringify(collaborators) },
    });
    return { id: c.id, dropped: null };
  } catch (e) {
    const err = e as GraphApiError;
    if (!(err instanceof GraphApiError) || err.isTokenError || err.isTransient) throw err;
    console.warn(`[social] collaborators rejected, retry without slug=${slug}: ${scrub(err.message)}`);
    const c = await graph<{ id: string }>(`/${igUserId}/media`, token, { method: "POST", params });
    return { id: c.id, dropped: scrub(err.message) };
  }
}

export function buildCaption(caption: string, hashtags: string[]): string {
  const tags = (hashtags ?? []).map((h) => `#${h.replace(/^#/, "")}`).join(" ");
  return tags ? `${caption.trim()}\n\n${tags}` : caption.trim();
}

async function waitContainer(creationId: string, token: string, deadlineAt?: number): Promise<void> {
  const deadline = Math.min(Date.now() + CONTAINER_WAIT_MS, deadlineAt ?? Number.POSITIVE_INFINITY);
  while (Date.now() < deadline) {
    const r = await graph<{ status_code?: string; status?: string }>(`/${creationId}`, token, { params: { fields: "status_code,status" } });
    const s = r.status_code ?? "";
    if (s === "FINISHED") return;
    if (s === "ERROR" || s === "EXPIRED") throw new GraphApiError(`컨테이너 상태 ${s}: ${r.status ?? ""}`.trim(), undefined, 400);
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
  // 408 은 isTransient 가 아니므로 504 로 올려 재시도 큐에 태운다. 컨테이너는 Meta 쪽에서 24시간 뒤 만료된다.
  throw new GraphApiError("컨테이너 처리 대기 시간 초과", undefined, 504);
}

function sleepWithin(ms: number, deadlineAt?: number): Promise<void> {
  const left = (deadlineAt ?? Number.POSITIVE_INFINITY) - Date.now();
  const wait = Math.max(0, Math.min(ms, left));
  return new Promise((res) => setTimeout(res, wait));
}

/**
 * media_publish 를 부르고, 9007(미디어 준비 안 됨)이면 간격을 두고 다시 부른다.
 * 함수 예산(deadlineAt)을 넘길 것 같으면 마지막 오류를 그대로 던져 큐 재시도(isTransient)로 넘긴다.
 */
async function publishWithRetry(
  igUserId: string,
  creationId: string,
  token: string,
  slug: string,
  deadlineAt?: number,
): Promise<{ id: string }> {
  const t0 = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await graph<{ id: string }>(`/${igUserId}/media_publish`, token, {
        method: "POST",
        params: { creation_id: creationId },
      });
    } catch (e) {
      const err = e as GraphApiError;
      const delay = PUBLISH_RETRY_MS[attempt];
      const deadline = deadlineAt ?? Number.POSITIVE_INFINITY;
      // 다음 시도 + 요청 1건 여유가 예산 안에 들어올 때만 재시도
      if (!(err instanceof GraphApiError) || !err.isMediaNotReady || delay === undefined || Date.now() + delay + 2_000 > deadline) {
        throw err;
      }
      log(`media not ready, retry ${attempt + 1} in ${delay}ms slug=${slug}`, t0);
      await sleepWithin(delay, deadlineAt);
    }
  }
}

/** quota_usage 가 상한에 닿았으면 true */
export async function quotaExhausted(igUserId: string, token: string): Promise<boolean> {
  try {
    const r = await graph<{ data?: { quota_usage?: number; config?: { quota_total?: number } }[] }>(
      `/${igUserId}/content_publishing_limit`,
      token,
      { params: { fields: "quota_usage,config" } },
    );
    const d = r.data?.[0];
    if (!d) return false;
    const total = d.config?.quota_total ?? 100;
    return (d.quota_usage ?? 0) >= total;
  } catch {
    return false; // 한도 조회 실패는 발행을 막지 않는다
  }
}

/** 이미지 1장 또는 캐러셀을 발행하고 media id 와 permalink 를 돌려준다 */
export async function publishToInstagram(
  post: SocialPostRow,
  igUserId: string,
  token: string,
  deadlineAt?: number,
): Promise<{ mediaId: string; permalink: string | null; collabDropped: string | null }> {
  const caption = buildCaption(post.caption, post.hashtags);
  const collaborators = cleanCollaborators(post.collaborators);
  const t0 = Date.now();
  let creationId: string;
  let collabDropped: string | null = null;

  if (post.kind === "carousel") {
    // 자식 컨테이너는 동시에 만든다. 장당 5초 안팎이라 5장을 차례로 만들면 함수 예산(50초)을 넘긴다. 순서는 배열 순서로 유지된다.
    const created = await Promise.all(
      post.media.map((m) =>
        graph<{ id: string }>(`/${igUserId}/media`, token, {
          method: "POST",
          params: { image_url: m.url, is_carousel_item: "true" },
        }),
      ),
    );
    const children = created.map((c) => c.id);
    log(`carousel children created n=${children.length} slug=${post.slug}`, t0);
    await Promise.all(children.map((id) => waitContainer(id, token, deadlineAt)));
    const parent = await createContainer(
      igUserId,
      token,
      { media_type: "CAROUSEL", children: children.join(","), caption },
      collaborators,
      post.slug,
    );
    creationId = parent.id;
    collabDropped = parent.dropped;
    // 부모 컨테이너는 생성 직후 FINISHED 로 보고되지만 실제 준비가 늦다. 최소 대기 후 상태를 본다.
    await sleepWithin(PARENT_SETTLE_MS, deadlineAt);
  } else {
    const c = await createContainer(igUserId, token, { image_url: post.media[0].url, caption }, collaborators, post.slug);
    creationId = c.id;
    collabDropped = c.dropped;
  }

  log(`container created slug=${post.slug}`, t0);
  await waitContainer(creationId, token, deadlineAt);
  log(`container finished slug=${post.slug}`, t0);
  const pub = await publishWithRetry(igUserId, creationId, token, post.slug, deadlineAt);
  log(`published slug=${post.slug}`, t0);

  let permalink: string | null = null;
  try {
    const info = await graph<{ permalink?: string }>(`/${pub.id}`, token, { params: { fields: "permalink" } });
    permalink = info.permalink ?? null;
  } catch {
    /* permalink 는 부가 정보 */
  }
  return { mediaId: pub.id, permalink, collabDropped };
}

/* ── 큐 처리 ───────────────────────────────────────────────────────── */

/** 가장 오래된 due 건 하나를 선점한다. 선점 표식은 last_attempt_at 갱신 + 조건부 업데이트. */
export async function claimNext(db: SupabaseClient): Promise<SocialPostRow | null> {
  const nowIso = new Date().toISOString();
  const { data: cands } = await db
    .from("social_post")
    .select("id,slug,kind,caption,hashtags,media,status,scheduled_at,ig_media_id,retry_count,last_attempt_at,collaborators")
    .eq("status", "scheduled")
    .lte("scheduled_at", nowIso)
    .order("scheduled_at", { ascending: true })
    .limit(5);
  for (const c of (cands ?? []) as (SocialPostRow & { last_attempt_at: string | null })[]) {
    // 60초 안에 다른 워커가 집은 건은 건너뛴다
    if (c.last_attempt_at && Date.now() - new Date(c.last_attempt_at).getTime() < 60_000) continue;
    let q = db.from("social_post").update({ last_attempt_at: nowIso }).eq("id", c.id).eq("status", "scheduled");
    q = c.last_attempt_at ? q.eq("last_attempt_at", c.last_attempt_at) : q.is("last_attempt_at", null);
    const { data: claimed } = await q.select("id").maybeSingle();
    if (claimed) return c;
  }
  return null;
}

export async function processOne(
  db: SupabaseClient,
  post: SocialPostRow,
  igUserId: string,
  token: string,
  deadlineAt: number = Date.now() + 40_000,
): Promise<PublishOutcome> {
  const t0 = Date.now();
  // 멱등성
  if (post.ig_media_id) {
    await db.from("social_post").update({ status: "published", published_at: new Date().toISOString() }).eq("id", post.id);
    return { slug: post.slug, result: "published", detail: "이미 발행된 media id 가 있어 상태만 맞췄다" };
  }
  if (!Array.isArray(post.media) || post.media.length === 0) {
    await markFailed(db, post, "미디어가 비어 있다");
    return { slug: post.slug, result: "failed", detail: "미디어 없음" };
  }

  if (await quotaExhausted(igUserId, token)) {
    await db.from("social_post").update({ last_attempt_at: null }).eq("id", post.id);
    return { slug: post.slug, result: "quota", detail: "24시간 발행 한도 도달, 다음 주기에 재시도" };
  }
  log(`quota checked slug=${post.slug}`, t0);

  try {
    const { mediaId, permalink, collabDropped } = await publishToInstagram(post, igUserId, token, deadlineAt);
    // 공동 작업자가 거절돼 태그 없이 나간 경우 failure_reason 에 메모로 남긴다(상태는 published). D-145
    const note = collabDropped ? `공동 작업자 태그 실패, 태그 없이 발행: ${collabDropped}`.slice(0, 500) : null;
    const { error: upErr } = await db
      .from("social_post")
      .update({ status: "published", ig_media_id: mediaId, ig_permalink: permalink, published_at: new Date().toISOString(), failure_reason: note })
      .eq("id", post.id);
    if (upErr) console.error(`[social] published but db update failed slug=${post.slug} media=${mediaId}: ${upErr.message}`);
    log(`done slug=${post.slug}`, t0);
    return { slug: post.slug, result: "published", permalink: permalink ?? undefined };
  } catch (e) {
    const err = e as GraphApiError;
    if (err instanceof GraphApiError && err.isTokenError) throw new TokenError(err.message);
    if (err instanceof GraphApiError && err.isTransient && post.retry_count < RETRY_MINUTES.length) {
      const delay = RETRY_MINUTES[post.retry_count];
      const next = new Date(Date.now() + delay * 60_000).toISOString();
      await db
        .from("social_post")
        .update({ retry_count: post.retry_count + 1, scheduled_at: next, last_attempt_at: null, failure_reason: `일시 오류, ${delay}분 뒤 재시도: ${err.message}` })
        .eq("id", post.id);
      return { slug: post.slug, result: "retry", detail: `${delay}분 뒤 재시도` };
    }
    await markFailed(db, post, scrub(err.message));
    return { slug: post.slug, result: "failed", detail: scrub(err.message) };
  }
}

async function markFailed(db: SupabaseClient, post: SocialPostRow, reason: string) {
  await db.from("social_post").update({ status: "failed", failure_reason: reason.slice(0, 500), last_attempt_at: null }).eq("id", post.id);
}

/** 오류 문자열에서 토큰 흔적을 지운다 */
export function scrub(s: string): string {
  return String(s ?? "").replace(/access_token=[^&\s]+/gi, "access_token=[redacted]").replace(/IG[A-Za-z0-9_-]{20,}/g, "[redacted]");
}
