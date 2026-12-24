import { isKtResult, saveKtResult } from "./ktResult";
// 결과물 다운로드 공용 헬퍼 — 카드 그리드·히스토리 보드·에셋 셀이 똑같이 복붙하던 것.
import type { Generation } from "../types";
import { postAssetsUpdated } from "./assetBroadcast";
import { chunked } from "./batching";
import { saveToDownloadDir } from "./downloadDir";
import { flashMsg } from "./flash";
import { API_PAUSED_MESSAGE, getApiPause, isApiRequest, jsonBody, jsonFetch } from "./http";
import { t } from "./i18n";
import { withQuery } from "./url";
import { managedAssetUrl } from "../shared/contracts/assets";
import { OperationContextChangedError, assertOperationContextCurrent, captureOperationContext } from "../app/operationContext";
import type { OperationContext } from "../shared/contracts/generation";

type DownloadOutcome = (id: string, result: "saved" | "requested" | "failed") => void;

export interface DownloadScope {
  context: Readonly<OperationContext>;
  assertCurrent: () => void;
  executionId?: string;
  onOutcome?: DownloadOutcome;
}

function manualScope(): DownloadScope {
  const context = captureOperationContext({ scope: "unknown", id: null, name: null });
  return { context, assertCurrent: () => assertOperationContextCurrent(context), executionId: "manual" };
}

function stopManualDownload(error: unknown): false {
  if (!(error instanceof OperationContextChangedError)) throw error;
  flashMsg(getApiPause() ? API_PAUSED_MESSAGE : "계정 또는 서버가 바뀌어 파일 받기를 멈췄습니다");
  return false;
}

// 다운로드 — bytes 를 받아 blob 으로 저장한다(파일명 보장 + 크롬 다운로드 목록 표시). 원격 URL
// (cloudfront 등)은 cross-origin 이라 a[download] 가 무시되지만, 힉스필드 CDN 이 CORS(*)를 허용하므로
// 브라우저가 직접 fetch 할 수 있다 → 백엔드 프록시 없이도(서버 재배포 불필요) 받아 저장된다.
// CORS 가 막힌 호스트면 같은 오리진 서버 프록시(/api/download)로, 그래도 안 되면 새 탭으로 폴백.
function _anchor(href: string, name?: string, newTab = false) {
  const a = document.createElement("a");
  a.href = href;
  if (name) a.download = name;
  if (newTab) {
    a.target = "_blank";
    a.rel = "noopener";
  }
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** 받은 양 알림 — 받은 바이트와 전체(Content-Length, 모르면 null). */
export type BlobProgress = (loaded: number, total: number | null) => void;

// 진행 알림을 줄 때만 몸을 조각으로 읽는다 — 안 주면 res.blob() 그대로(지금 동작)
async function readBlob(res: Response, onProgress?: BlobProgress): Promise<Blob> {
  if (!onProgress || !res.body) return res.blob();
  const total = Number(res.headers.get("Content-Length")) || null;
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let loaded = 0;
  onProgress(0, total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  return new Blob(parts as BlobPart[], { type: res.headers.get("Content-Type") || "" });
}

// bytes 를 Blob 으로 받는다(실패 시 null). 로컬(/...)은 쿠키 동봉·직접, 원격은 CDN CORS(*)로 직접
// 받고, CORS 막힌 호스트면 같은 오리진 서버 프록시(/api/download)로 재시도.
export async function fetchBlob(
  url: string,
  name: string,
  genId?: string,
  // 호출측 타임아웃/문맥 중단 — 폴백에도 적용. onProgress = 받은 양(수정 창의 로딩 링)
  init?: { signal?: AbortSignal; assertCurrent?: () => void; onProgress?: BlobProgress },
): Promise<Blob | null> {
  const assertCurrent = init?.assertCurrent;
  const onProgress = init?.onProgress;
  assertCurrent?.();
  url = managedAssetUrl(url) || url;
  const signal = init?.signal;
  // genId 를 아는 다운로드는 허브를 거친다 — 허브가 파일에 '이 생성물이다'를 새겨서 준다(각인).
  // 브라우저가 CDN 에서 직접 받으면 각인할 기회가 없다. 허브가 실패하면 아래 직접 받기로 폴백해
  // 다운로드 자체는 막히지 않는다(각인은 있으면 좋은 것이지 필수 조건이 아니다).
  if (genId) {
    try {
      const res = await fetch(
        withQuery("/api/download", { url, name, gen_id: genId }),
        { credentials: "include", signal },
      );
      assertCurrent?.();
      if (res.ok) { const blob = await readBlob(res, onProgress); assertCurrent?.(); return blob; }
    } catch {
      assertCurrent?.();
      /* 허브 경유 실패 → 아래 기존 경로로 폴백 */
    }
  }
  try {
    assertCurrent?.();
    const res = await fetch(url, url.startsWith("/") ? { credentials: "include", signal } : { signal });
    assertCurrent?.();
    if (res.ok) { const blob = await readBlob(res, onProgress); assertCurrent?.(); return blob; }
  } catch {
    assertCurrent?.();
    /* 직접 실패 → 프록시 시도(로컬 제외) */
  }
  if (url.startsWith("/")) return null;
  try {
    assertCurrent?.();
    const res = await fetch(
      withQuery("/api/download", { url, name }),
      { credentials: "include", signal },
    );
    assertCurrent?.();
    if (res.ok) { const blob = await readBlob(res, onProgress); assertCurrent?.(); return blob; }
  } catch {
    assertCurrent?.();
    /* 프록시도 실패 */
  }
  return null;
}

// 받는 중인 파일(주소·이름) — 받는 동안 같은 파일을 다시 청하면(단추 연타, 일괄이 도는 중의 단건) 받던 것을 같이 기다린다.
// 따로 받으면 브라우저가 같은 파일의 사본('이름 (1)')을 하나씩 더 만든다(조작 규칙 39). 다 받은 뒤의 다시 누름은 전처럼 새로 받는다.
// 생성물은 이름 대신 생성물로 가린다 — 이름 요청이 시간을 넘겨 옛 이름으로 받는 중에 다시 누르면 그사이 번호 이름이 와서
// 이름만 다른 같은 파일을 또 받는다(Codex 통합 검토 P2, 2026-10-13).
type DownloadResult = { ok: boolean; savedToDir: boolean };
const inFlight = new Map<string, Promise<DownloadResult>>();
const fileKey = (url: string, name: string, genId: string | undefined, scope: DownloadScope) => JSON.stringify([
  genId ? [url, "gen", genId] : [url, name], scope.executionId, scope.context,
]);
function _download(url: string, name: string, genId: string | undefined, scope: DownloadScope): Promise<DownloadResult> {
  scope.assertCurrent();
  const key = fileKey(url, name, genId, scope);
  const running = inFlight.get(key);
  if (running) return running;
  const task = _downloadNow(url, name, genId, scope).finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

// 다운로드 실행 + '지정 다운로드 폴더에 직접 저장했는지'(savedToDir)까지 반환. savedToDir 는
// Assets 실시간 갱신 판단에 쓴다 — 그 폴더가 Assets 마운트와 같은 로컬 폴더면 새 파일이 곧 뜬다.
async function _downloadNow(
  url: string,
  name: string,
  genId: string | undefined,
  scope: DownloadScope,
): Promise<DownloadResult> {
  scope.assertCurrent();
  if (isKtResult(url)) {
    try { url = await saveKtResult(url); }
    catch (error) {
      scope.assertCurrent();
      flashMsg(error instanceof Error ? error.message : "KT 결과 저장 실패");
      return { ok: false, savedToDir: false };
    }
  }
  const blob = await fetchBlob(url, name, genId, { assertCurrent: scope.assertCurrent });
  scope.assertCurrent();
  if (blob) {
    // 지정 다운로드 폴더가 있으면 프롬프트 없이 그곳에 직접 저장. 없거나 실패하면 일반 다운로드.
    const saved = await saveToDownloadDir(name, blob, scope.assertCurrent);
    scope.assertCurrent();
    if (saved) return { ok: true, savedToDir: true };
    const blobUrl = URL.createObjectURL(blob);
    _anchor(blobUrl, name);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    return { ok: true, savedToDir: false };
  }
  // bytes 를 못 받음 — 로컬(/...)은 a[download] 가 동작하므로 저장 성공, 원격은 새 탭(저장 보장
  // 안 됨)이라 '실패'로 보고해 호출측·사용자가 알게 한다.
  if (url.startsWith("/")) {
    scope.assertCurrent();
    // 멈춤(다른 탭 로그아웃 — 4B) 때문에 못 받은 /api 주소를 링크로 다시 부르지 않는다 — 링크는 관문을 지나지 않는다(Codex E9)
    if (getApiPause() && isApiRequest(url)) {
      flashMsg(API_PAUSED_MESSAGE);
      return { ok: false, savedToDir: false };
    }
    _anchor(url, name);
    return { ok: true, savedToDir: false };
  }
  scope.assertCurrent();
  _anchor(url, undefined, true);
  flashMsg(t("다운로드 직접 저장 실패 — 새 탭에서 열었습니다: {name}").replace("{name}", () => name));
  return { ok: false, savedToDir: false };
}

// 지정 다운로드 폴더에 저장했으면, Assets 창이 현재 프로젝트를 다시 스캔하도록 알린다(그 폴더가
// Assets 마운트와 같은 로컬 폴더일 때만 새 파일이 실제로 보인다). FSA write flush 가 백엔드 디스크
// 스캔에 반영될 짧은 시간을 준 뒤 브로드캐스트(레이스로 낡은 목록을 받는 것 방지). 빈 배열 =
// 프로젝트 특정 없이 현재 열린 프로젝트 새로고침(useAssetBroadcastSync).
function notifyAssetsMaybeChanged(scope?: DownloadScope): void {
  setTimeout(() => {
    try { scope?.assertCurrent(); } catch { return; }
    postAssetsUpdated([]);
  }, 200);
}

// true = 파일명대로 디스크에 깔끔히 저장됨. false = 직접 저장 실패 → 새 탭 폴백(파일명 미적용·에러
// 페이지/팝업차단 가능). 예전엔 fire-and-forget 라 실패해도 사용자가 '저장됨'으로 오인했다.
export async function download(url: string, name: string, genId?: string): Promise<boolean> {
  try { return (await _download(url, name, genId, manualScope())).ok; }
  catch (error) { return stopManualDownload(error); }
}

// 단건 다운로드(카드·보드·에셋 호버 버튼 공용) — 클릭 즉시 '1개 다운로드 시작…' 토스트로
// 피드백을 준다(일괄 다운로드와 동일 문구). 원격 저장 실패 시엔 _download 가 안내 토스트를 띄운다.
// bulk 는 downloadMany 가 시작/결과 토스트를 따로 내므로 이 래퍼를 쓰지 않는다(토스트 중복 방지).
// genId 를 주면 허브가 파일에 각인해서 내려준다(나중에 캔버스에 끌어다 놓으면 복원). 폴더에서
// 고른 외부 파일처럼 생성물이 아닌 것은 genId 없이 부르면 된다.
// announced = 시작 토스트를 부르는 쪽이 이미 띄웠다(downloadGeneration — 이름을 받기 전에 먼저 알린다).
export async function downloadOne(url: string, name: string, genId?: string, announced = false, scope?: DownloadScope): Promise<boolean> {
  if (!scope) return downloadOne(url, name, genId, announced, manualScope()).catch(stopManualDownload);
  scope.assertCurrent();
  const joined = inFlight.has(fileKey(url, name, genId, scope)); // 같은 파일·문맥의 요청만 합류
  if (joined || !announced) flashMsg(joined ? t("이미 받는 중입니다") : t("1개 다운로드 시작"));
  const { ok, savedToDir } = await _download(url, name, genId, scope);
  scope.assertCurrent();
  if (savedToDir && !joined) notifyAssetsMaybeChanged(scope);
  return ok;
}

// ── 생성물의 다운로드 이름 = 우리 파일 이름 규칙(docs/EXPORT_SYNC_DESIGN.md §7) ──────────────────────
// `<프로젝트>_<폴더>_<work|share|fin>_<작업자>_<번호>` — 공유·최종 저장, Resolve 보내기와 같은 번호다. 이름은 허브가 정한다
// (번호의 장부가 렌더 폴더에 있다). **실제로 받을 때만** 부른다 — 부르는 것만으로 번호가 생긴다(미리보기·목록에서 부르지 않는다).
// numbered=false = 번호를 받지 못해(렌더 폴더 미연결 등) 같은 꼴의 임시 이름을 받았다.
export type DownloadNameInfo = { name: string; numbered: boolean };
const DOWNLOAD_NAMES_LIMIT = 200; // 백엔드 /api/download/names 계약 상한
const noNumberNotice = (count: number, total: number) => total > 1
  ? t("{count}개는 번호를 받지 못해 임시 이름으로 받았습니다 — 계속되면 프로젝트의 렌더 폴더 연결을 확인하세요").replace("{count}", String(count))
  : t("번호를 받지 못해 임시 이름으로 받았습니다 — 계속되면 프로젝트의 렌더 폴더 연결을 확인하세요");

// 이름을 묻는 중인 생성물 → 그 답. 단건과 일괄이 같은 생성물을 동시에 물으면 한 답을 같이 쓴다 — 따로 물어 한쪽만 번호를 못
// 받으면 같은 파일을 두 이름으로 받는다(주소·이름으로 거르는 중복 방지를 빠져나간다, Codex 코드 리뷰).
const nameRequests = new Map<string, Promise<DownloadNameInfo | undefined>>();
// 허브(NAS)가 멎어도 다운로드는 시작한다 — 이만큼 기다려도 답이 없으면 옛 이름으로 받는다(처음 받는 이름은 건마다 NAS 에 적는다).
const namesTimeoutMs = (count: number) => Math.min(60_000, 10_000 + count * 300);

function requestDownloadNames(ids: string[]): Promise<Record<string, DownloadNameInfo>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), namesTimeoutMs(ids.length));
  return jsonFetch<{ names: Record<string, DownloadNameInfo> }>("/api/download/names", {
    method: "POST",
    body: jsonBody({ gen_ids: ids }),
    signal: controller.signal,
  })
    .then((answer) => answer.names, () => ({})) // 이름을 못 받아도 다운로드는 막지 않는다 — 부르는 쪽이 옛 이름으로 받고 알린다
    .finally(() => clearTimeout(timer));
}

// isCurrent = 누른 때의 계정·서버가 아직 그대로인가 — 바뀌었으면 다음 묶음은 묻지 않는다(이 요청이 번호를 실제로 매긴다, 묶음 리뷰 재확인 2)
export async function generationDownloadNames(genIds: string[], isCurrent?: () => boolean): Promise<Record<string, DownloadNameInfo>> {
  const ids = [...new Set(genIds)];
  // 같이 기다리는 열쇠에 계정·서버를 넣는다 — 다른 계정의 건너뛴 묶음(빈 답)에 합류하면 번호 없이 받는다(재확인 3 지적 2)
  const context = captureOperationContext({ scope: "unknown", id: null, name: null });
  const keyOf = (id: string) => `${context.sessionEpoch}|${context.accountNamespace}|${context.serverOrigin}|${context.authority}|${id}`;
  let previous: Promise<unknown> | null = null;
  for (const page of chunked(ids.filter((id) => !nameRequests.has(keyOf(id))), DOWNLOAD_NAMES_LIMIT)) {
    // 첫 묶음은 바로 묻고, 다음 묶음은 앞의 것이 끝난 뒤에 — 허브가 번호를 한 요청씩 준다(동시에 물으면 뒤의 것은 임시 이름을 받는다)
    const ask = () => (isCurrent && !isCurrent() ? Promise.resolve({}) : requestDownloadNames(page));
    const request: Promise<Record<string, DownloadNameInfo>> = previous ? previous.then(ask) : ask();
    previous = request;
    for (const id of page) {
      const mine: Promise<DownloadNameInfo | undefined> = request
        .then((names) => names[id])
        .finally(() => { if (nameRequests.get(keyOf(id)) === mine) nameRequests.delete(keyOf(id)); });
      nameRequests.set(keyOf(id), mine);
    }
  }
  const waiting = ids.map((id) => [id, nameRequests.get(keyOf(id))] as const); // 기다리기 전에 모아 둔다(끝난 것은 지도에서 빠진다)
  const names: Record<string, DownloadNameInfo> = {};
  for (const [id, answer] of waiting) {
    const info = await answer;
    if (info) names[id] = info;
  }
  return names;
}

// 생성물 하나 받기(카드·보드·크게 보기 공용) — 허브가 정한 이름으로 받는다. fallbackName = 허브가 이름을 주지 못했을 때의 옛 이름.
// 이름을 받는 동안 다시 누르면 받던 것을 같이 기다린다(조작 규칙 39 — 이름 요청도, 번호도 하나만).
const naming = new Map<string, Promise<boolean>>();
export function downloadGeneration(url: string, genId: string, fallbackName: string): Promise<boolean> {
  const scope = manualScope();
  const key = JSON.stringify([scope.context, genId]);
  const running = naming.get(key);
  if (running) {
    flashMsg(t("이미 받는 중입니다"));
    return running;
  }
  flashMsg(t("1개 다운로드 시작"));
  const task = (async () => {
    scope.assertCurrent(); // 이름 요청만으로도 번호가 발급된다.
    const named = (await generationDownloadNames([genId]))[genId];
    const ok = await downloadOne(url, named?.name ?? fallbackName, genId, true, scope);
    if (ok && !named?.numbered) flashMsg(noNumberNotice(1, 1));
    return ok;
  })().catch(stopManualDownload).finally(() => naming.delete(key));
  naming.set(key, task);
  return task;
}

// 일괄 받기의 이름을 허브가 정한 것으로 바꾼다 — 이름을 못 받은 건은 옛 이름 그대로 둔다.
// notice = 번호를 받지 못한 건이 있을 때 다 받은 뒤에 띄울 안내(없으면 null).
export async function nameGenerationItems<T extends { name: string; genId: string }>(
  items: T[],
  isCurrent?: () => boolean,
): Promise<{ items: T[]; notice: string | null }> {
  const names = await generationDownloadNames(items.map((item) => item.genId), isCurrent);
  const unnumbered = items.filter((item) => !names[item.genId]?.numbered).length;
  return {
    items: items.map((item) => ({ ...item, name: names[item.genId]?.name ?? item.name })),
    notice: unnumbered ? noNumberNotice(unnumbered, items.length) : null,
  };
}

// ── ZIP 으로 받기 ──────────────────────────────────────────
// 각 파일은 하나씩 받을 때와 같은 길(fetchBlob — 허브 각인 포함)로 받아 압축 없이(STORE) 담는다 — 그림·영상은 이미 압축돼 다시 줄지 않는다.
// 파일 바이트는 CRC 를 셀 때만 잠깐 읽고 Blob 그대로 이어 붙인다(묶음 전체를 메모리에 한꺼번에 올리지 않는다).
// ZIP32 위치는 부호 없는 32비트지만, 도구 호환성과 브라우저 Blob 부담을 고려해 한 조각을 2 GiB 미만으로 제한한다.
const ZIP_LIMIT = 0x7fffffff;
/** 여러 장 받기 방식 — 선택 막대의 Files(하나씩) / ZIP(묶음). */
export type DownloadMode = "files" | "zip";
let crcTable: Uint32Array | null = null;
// CRC 는 8MB 조각씩 읽는다 — 큰 영상 하나를 통째로 메모리에 올리지 않고, 조각 사이마다 화면에 차례를 돌려준다(묶음 리뷰 R6).
// shortcut: 계산은 화면 스레드 — 조각 사이에만 쉰다. 아주 큰 묶음이 잦아지면 작업 스레드(Worker)로.
const CRC_CHUNK = 8 * 1024 * 1024;
async function blobCrc32(blob: Blob): Promise<number> {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let at = 0; at < blob.size; at += CRC_CHUNK) {
    const bytes = new Uint8Array(await blob.slice(at, at + CRC_CHUNK).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
// 묶은 ZIP 전체 크기 = 파일마다 머리말 30 + 목록 줄 46 + 이름 두 번 + 내용, 끝 기록 22 — 위치값이 32비트를 넘으면 못 만든다(R7)
const zipEntryBytes = (nameBytes: number, size: number) => 76 + nameBytes * 2 + size;

// 한 폴더에 풀어도 겹치지 않도록 조각을 넘어 같은 이름은 _2, _3 … 으로 이어 간다.
function zipNameAllocator() {
  const next = new Map<string, number>();
  return (name: string) => {
    const key = name.toLowerCase();
    let i = next.get(key) ?? 2;
    let candidate = name;
    const dot = name.lastIndexOf(".");
    while (next.has(candidate.toLowerCase())) {
      candidate = dot > 0 ? `${name.slice(0, dot)}_${i}${name.slice(dot)}` : `${name}_${i}`;
      i++;
    }
    // 용량 초과로 빠진 파일은 이름을 차지하지 않는다.
    return { name: candidate, reserve() {
      next.set(key, i);
      next.set(candidate.toLowerCase(), 2);
      return candidate;
    } };
  };
}

export function uniqueZipNames(names: string[]): string[] {
  const allocate = zipNameAllocator();
  return names.map(name => allocate(name).reserve());
}

export async function buildStoreZip(files: { name: string; blob: Blob }[]): Promise<Blob> {
  const encoder = new TextEncoder();
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const crc = await blobCrc32(file.blob);
    const size = file.blob.size;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // 이름 = UTF-8(한글 이름)
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, nameBytes.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, size, true);
    entry.setUint32(24, size, true);
    entry.setUint16(28, nameBytes.length, true);
    entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), nameBytes);
    parts.push(local.buffer, nameBytes, file.blob);
    offset += 30 + nameBytes.length + size;
  }
  const centralSize = central.reduce((sum, bytes) => sum + bytes.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...(central as BlobPart[]), end.buffer], { type: "application/zip" });
}

/** ok·parts는 폴더 저장 또는 브라우저 요청까지 끝낸 파일·ZIP 수. oversized는 failed에 포함된다. */
export type ZipResult = { ok: number; failed: number; parts: number; oversized: number; reason?: "context_changed" };

export async function downloadZip(
  items: { url: string; name: string; genId?: string }[],
  zipName: string,
  onProgress?: (done: number, total: number) => void,
  // 누른 때의 계정·서버 — 부르는 쪽이 이름을 묻기 전에 잡아 넘긴다(재확인 지적 2). 받는 사이·저장 권한을 기다리는 사이에 바뀌면 멈춘다
  context: OperationContext = captureOperationContext({ scope: "unknown", id: null, name: null }),
  scope?: DownloadScope,
  maxBytes = ZIP_LIMIT,
): Promise<ZipResult> {
  const assertCurrent = () => {
    assertOperationContextCurrent(context);
    scope?.assertCurrent();
  };
  const limit = Math.min(maxBytes, ZIP_LIMIT);
  const encoder = new TextEncoder();
  const got: { name: string; blob: Blob; genId?: string }[] = [];
  const allocateName = zipNameAllocator();
  let ok = 0, parts = 0, oversized = 0;
  let bytes = 22;
  const result = (): ZipResult => ({ ok, failed: items.length - ok, parts, oversized });
  const savePart = async (last: boolean) => {
    assertCurrent();
    const name = last && !parts ? zipName : `${zipName.replace(/\.zip$/i, "")}_${parts + 1}.zip`;
    const zip = await buildStoreZip(got);
    assertCurrent();
    const saved = await saveToDownloadDir(name, zip, assertCurrent);
    // 칸의 마지막 저장은 기존처럼 문맥까지 확인한다. 중간 저장은 성공을 기록한 뒤 다음 조각 전에 확인한다.
    if (!saved || (scope && last)) assertCurrent();
    if (saved) notifyAssetsMaybeChanged(scope);
    else {
      const blobUrl = URL.createObjectURL(zip);
      _anchor(blobUrl, name);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    }
    parts++;
    ok += got.length;
    for (const file of got) if (file.genId) scope?.onOutcome?.(file.genId, saved ? "saved" : "requested");
    got.length = 0;
    bytes = 22;
  };
  try {
    for (const [index, item] of items.entries()) {
      assertCurrent();
      onProgress?.(index, items.length);
      const url = isKtResult(item.url) ? await saveKtResult(item.url).catch(error => {
        assertCurrent();
        flashMsg(error instanceof Error ? error.message : "KT 결과 저장 실패");
        return null;
      }) : item.url;
      const blob = url ? await fetchBlob(url, item.name, item.genId, { assertCurrent }) : null;
      assertCurrent();
      // 혼자서도 안 들어가면 건너뛴다. 다음 조각에 넣을 파일이 확실할 때만 첫 ZIP에 번호를 붙인다.
      if (!blob) {
        if (item.genId) scope?.onOutcome?.(item.genId, "failed");
        continue;
      }
      const candidate = allocateName(item.name);
      const nameBytes = encoder.encode(candidate.name).length;
      const entryBytes = zipEntryBytes(nameBytes, blob.size);
      if (22 + entryBytes > limit || nameBytes > 0xffff) {
        oversized++;
        if (item.genId) scope?.onOutcome?.(item.genId, "failed");
        continue;
      }
      if (got.length === 0xffff || bytes + entryBytes > limit) {
        await savePart(false);
        assertCurrent();
      }
      got.push({ name: candidate.reserve(), blob, genId: item.genId });
      bytes += entryBytes;
    }
    onProgress?.(items.length, items.length);
    if (got.length) await savePart(true);
  } catch (error) {
    if (error instanceof OperationContextChangedError) return { ...result(), reason: "context_changed" };
    throw error;
  }
  return result();
}

// 메모리에서 만든 텍스트(예: .md 지시문)를 파일로 저장 — Blob+object URL(_anchor 재사용).
export function downloadText(filename: string, text: string, mime = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type: mime + ";charset=utf-8" }));
  _anchor(url, filename);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 옛 다운로드 파일명 — 지금은 허브가 이름을 주지 못했을 때(downloadGeneration·nameGenerationItems 의 대체값)만 쓴다.
// 레퍼런스로 추가할 때 쓰는 이름(addRefFromGen 과 동일 규칙): 소스명(@이름) 우선, 없으면 'img-/vid-{id 앞 8자}'.
// 경로 금지문자는 _ 로. 타입별 확장자.
export function downloadName(gen: Generation, type: string): string {
  const isVid = type === "video";
  const base = (gen.source_name || `${isVid ? "vid" : "img"}-${gen.id.slice(0, 8)}`)
    .replace(/[\\/:*?"<>|]+/g, "_")
    .trim();
  return `${base || gen.id}.${isVid ? "mp4" : "png"}`;
}

export function downloadItemsForGenerations(
  gens: Generation[],
): { url: string; name: string; genId: string }[] {
  return gens.flatMap((g) => {
    const asset = g.assets?.[0];
    return asset
      ? [{ url: asset.file_path, name: downloadName(g, asset.type), genId: g.id }]
      : [];
  });
}

// 여러 건 일괄 다운로드 — 순차 호출. 각 건이 fetch→blob 으로 완전히 받아 저장된 뒤 다음으로
// 넘어가고, 짧은 스태거로 브라우저의 '다중 다운로드 차단'을 회피한다. Assets 갱신 알림은 매 건마다가
// 아니라 배치 끝에 1회만(스팸·부하 방지).
export async function downloadMany(
  items: { url: string; name: string; genId?: string }[],
  scope: DownloadScope = manualScope(),
): Promise<{ ok: number; failed: number }> {
  let ok = 0;
  let failed = 0;
  let anySaved = false;
  for (const it of items) {
    const r = await _download(it.url, it.name, it.genId, scope);
    scope.assertCurrent();
    if (it.genId) scope.onOutcome?.(it.genId, !r.ok ? "failed" : r.savedToDir ? "saved" : "requested");
    if (r.ok) ok++;
    else failed++;
    if (r.savedToDir) anySaved = true;
    await new Promise((r) => setTimeout(r, 250));
  }
  scope.assertCurrent();
  if (anySaved) notifyAssetsMaybeChanged(scope);
  return { ok, failed };
}
