// 허브 답만 임대의 근거다. WS·타이머·창 복귀는 재확인할 신호일 뿐이다.
import { useSyncExternalStore } from "react";
import { getAccountNamespace } from "./accountScope";
import { flashMsg } from "./flash";
import { EXPECT_ACCOUNT_HEADER, hubHasFeature, subscribeHubFeatures } from "./hubFeatures";
import { getApiPause, jsonFetch, subscribeApiPause } from "./http";
import { collectCanvasForWriter, flushWriterInput, hasProfileSceneWriter, isCanvasWindow, isSceneWindow, setCanvasLeaseRecheck, setHubCanvasPaused, subscribeProfileSceneWriter } from "./popupWindows";
import { SCENE_WRITER_FEATURE, NOTEBOOK_PROTOCOL_HEADERS, buildSceneNotebookClose, invalidateNotebookStart, prepareNotebookStart, setSceneNotebookTokenProvider, syncSceneNotebook, subscribeNotebookSyncResult, type NotebookStartApproval, type NotebookSyncResult, type NotebookToken } from "./sceneNotebook";
import { isNotebookWriteHeld, sceneLeaseGeneration, setAsidePendingWrites, setSceneLeaseGeneration, settleSceneWrites, subscribeNotebookWriteHold } from "./sceneStore";
import { listScenes, subscribeScenesPersisted } from "./scenes";
import { t } from "./i18n";
import { APP_EVENTS } from "./appEvents";

/** 허브 표식/시작을 기다리지 않고 이미 받은 입력을 저장소에 접수한다. */
export function flushSceneWriterInput(): void { flushWriterInput(flushPending); }

export type WriterMode = "disabled" | "checking" | "syncing" | "writer" | "uncertain" | "away" | "taking" | "giving" | "local_only";
export interface WriterView { mode: WriterMode; handed: boolean; localCount: number; error?: string; floating?: boolean }
export interface WriterStatus {
  boot_id: string; account_epoch: number; token?: string;
  writer: { browser_id: string; tab_id: string; generation: string; expires_in_ms: number } | null;
  handoff: { request_id: string; generation: string; browser_id: string; tab_id: string } | null;
  request_id?: string;
}
interface WriterDeps {
  account: () => string;
  eligible: () => boolean;
  send: (account: string, body: Record<string, unknown>) => Promise<WriterStatus>;
  sync: (fresh?: boolean, startApproval?: NotebookStartApproval) => Promise<NotebookSyncResult>;
  settle: (collectScenes?: boolean) => Promise<boolean>;
  lost: () => void;
  generation: (account: string, value: string | null) => void;
  changed: (view: WriterView) => void;
  notice: (text: string) => void;
  names: (ids: string[]) => string;
  localCount: () => number;
  canRetryLocal?: (reason: string | undefined, sceneIds: string[]) => boolean;
}
/** 지금의 모든 씬으로 중단 사유 해소를 확인한다. 최초 초과 ID만 보면 이후 추가한 큰 씬을 놓친다. */
export function canRetryLocalNotebook(reason: string | undefined): boolean {
  if (reason === "start_confirmation") return false;
  const scenes = listScenes(null);
  if (reason === "empty_notebook") return scenes.length > 0;
  if (reason !== "start_too_big") return true;
  try { return scenes.every(scene => new TextEncoder().encode(JSON.stringify(scene)).byteLength <= 5 * 1024 * 1024); }
  catch { return false; }
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); })]);
  } finally { clearTimeout(timer); }
}
const blocked = (mode: WriterMode) => ["away", "taking", "giving", "checking", "syncing"].includes(mode);
const id = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const errorCode = (e: unknown) => (e as { detail?: string })?.detail;

/** 환경 의존 동작은 주입한다. 계정 A→B→A도 단조 epoch으로 늦은 응답을 버린다. */
export class SceneWriterClient {
  view: WriterView = { mode: "disabled", handed: false, localCount: 0 };
  private epoch = 0;
  private account = "";
  private lease: NotebookToken | null = null;
  private confirmedUntil = 0;
  private active = false;
  private busy: Promise<void> | null = null;
  private taking = false;
  private boot = "";
  private accountEpoch = -1;
  private localStopped = false;
  private localReason: string | undefined;
  private localSceneIds: string[] = [];
  private prepared = false;
  private again = false;
  private pendingNotice: string | undefined;
  private mayClaim = true;
  private retryClaimAt: number | null = null;
  private retryClaimDelay = 20_000;
  private reconciled = false;
  private needsSync = false;
  private startApproval: NotebookStartApproval | undefined;
  constructor(private deps: WriterDeps, private browserId: string, private tabId: string) {}
  token = (): NotebookToken | null => this.active && this.deps.eligible() && this.account === this.deps.account() &&
    this.prepared && performance.now() < this.confirmedUntil ? this.lease : null;
  private show(mode: WriterMode, handed = this.view.handed, error?: string) {
    this.view = { mode, handed, localCount: this.deps.localCount(), ...(error ? { error } : {}) };
    this.deps.changed(this.view);
  }
  configure(enabled: boolean) {
    const account = this.deps.account();
    if (this.active === enabled && this.account === account) return;
    invalidateNotebookStart();
    this.startApproval = undefined;
    // 해제는 캡처한 계정/토큰으로만 보낸다. 늦은 응답은 새 계정의 상태를 바꾸지 않는다.
    if (this.lease) void this.deps.send(this.account, { action: "release", token: this.lease.token }).catch(() => {});
    this.epoch++;
    this.active = enabled;
    this.account = account;
    this.lease = null;
    this.confirmedUntil = 0;
    this.busy = null;
    this.taking = false;
    this.boot = "";
    this.accountEpoch = -1;
    this.localStopped = false;
    this.localReason = undefined;
    this.localSceneIds = [];
    this.prepared = false;
    this.reconciled = false;
    this.needsSync = false;
    this.pendingNotice = undefined;
    this.mayClaim = true;
    this.retryClaimAt = null;
    this.retryClaimDelay = 20_000;
    if (enabled) this.deps.generation(account, null);
    this.show(enabled ? "checking" : "disabled", false);
  }
  private valid(epoch: number) { return this.active && epoch === this.epoch && this.account === this.deps.account() && this.deps.eligible(); }
  private send(action: string, extra: Record<string, unknown> = {}) {
    return this.deps.send(this.account, { action, browser_id: this.browserId, tab_id: this.tabId, ...extra });
  }
  private lose(handed = false) {
    this.mayClaim = false;
    this.retryClaimAt = null;
    if (this.view.mode === "away" && !this.lease) return;
    this.confirmedUntil = 0;
    this.lease = null;
    this.prepared = false;
    this.reconciled = false;
    this.pendingNotice = undefined;
    this.deps.lost();
    this.deps.generation(this.account, null);
    this.show("away", handed);
  }
  uncertain() {
    this.confirmedUntil = 0; // 정지/BFCache 복귀 직후에는 renew보다 업로드가 먼저 갈 수 없다.
    if ((!blocked(this.view.mode) || this.view.mode === "checking") && this.active && !this.localStopped) this.show("uncertain");
  }
  resume() {
    if (!this.active || this.taking || this.view.mode === "giving") return;
    if (this.lease && performance.now() >= this.confirmedUntil) this.uncertain();
  }
  localChanged() {
    if (this.localStopped && this.localReason !== "start_confirmation" && this.deps.canRetryLocal?.(this.localReason, this.localSceneIds) !== false) this.localStopped = false;
  }
  canvasReturned() {
    if (this.retryClaimAt !== null || this.lease && !this.prepared) this.retryClaimAt = 0;
  }
  private localReady() {
    if (this.localReason === "start_confirmation" && !this.startApproval) return false;
    if (this.localReason && this.deps.canRetryLocal?.(this.localReason, this.localSceneIds) === false) {
      this.localStopped = true;
      this.show("local_only");
      return false;
    }
    return true;
  }
  private async failedStart(epoch: number, error = t("캔버스를 맞추지 못했습니다. 전체 내보내기로 작업을 보관한 뒤 다시 시도해 주세요."), retry = false) {
    const token = this.lease?.token;
    this.confirmedUntil = 0;
    if (token) { try { await this.send("release", { token }); } catch { /* 만료가 남아도 원래 토큰으로만 해제한다. */ } }
    if (!this.valid(epoch)) return;
    const retryAt = this.retryClaimAt === 0 ? 0 : Date.now() + this.retryClaimDelay;
    this.lose();
    this.retryClaimAt = retry ? retryAt : null;
    if (retry) this.retryClaimDelay = Math.min(this.retryClaimDelay * 2, 300_000); // 20초 확인 주기에서 두 배씩 늦추되 5분을 넘기지 않는다.
    this.show("away", false, error);
  }
  private confirm(status: WriterStatus) {
    if (!status.writer || !status.token) throw new Error("invalid_writer_reply");
    this.boot = status.boot_id;
    this.mayClaim = true;
    this.accountEpoch = status.account_epoch;
    this.lease = { account: this.account, token: status.token, generation: status.writer.generation };
    this.confirmedUntil = performance.now() + Math.max(0, status.writer.expires_in_ms - 1000);
    this.deps.generation(this.account, status.writer.generation);
  }
  private async reconcile(epoch: number) {
    // 이미 쓰던 탭의 일시 실패는 로컬 편집을 유지한다. 최초 맞추기만 유한하게 재시도한다.
    let result: NotebookSyncResult = { status: "retry", changed: false, visibleChanged: false };
    for (let attempt = 0; attempt < (this.reconciled ? 1 : 3); attempt++) {
      result = await this.deps.sync(false, this.startApproval);
      if (!this.valid(epoch)) return;
      if (result.status !== "retry") break;
    }
    if (!this.valid(epoch)) return;
    if (result.status === "ready") {
      this.reconciled = true;
      this.localReason = undefined;
      this.localSceneIds = [];
      this.show("writer", false);
      if (this.pendingNotice) this.deps.notice(this.pendingNotice);
      this.pendingNotice = undefined;
    } else if (result.status === "local_only") {
      this.confirmedUntil = 0;
      let released = false;
      try { await this.send("release", { token: this.lease?.token }); released = true; }
      catch (error) { released = errorCode(error) === "writer_required"; }
      if (!this.valid(epoch)) return;
      if (released) this.lease = null;
      this.localReason = result.reason;
      this.localSceneIds = [...(result.sceneIds ?? [])];
      this.localStopped = true;
      this.show("local_only");
      if (result.reason === "start_too_big") this.deps.notice(t("5MB가 넘는 씬이 있어 다른 브라우저와 같이 쓰지 못합니다 — 이 브라우저에만 저장됩니다: {names}").replace("{names}", this.deps.names(result.sceneIds ?? [])));
    } else if (result.status === "waiting_token") {
      if (["writer_required", "writer_changed", "writer_expired"].includes(result.reason ?? "")) this.lose();
      else if (!this.reconciled) await this.failedStart(epoch);
      else this.uncertain();
    } else if (this.reconciled) this.uncertain();
    else await this.failedStart(epoch);
  }
  refresh(synchronize = true, renew = false): Promise<void> {
    if (!this.active || !this.deps.eligible() || this.taking || this.localStopped) return Promise.resolve();
    this.needsSync ||= synchronize;
    if (this.busy) { this.again = true; return this.busy; }
    const epoch = this.epoch;
    const work = this.check(epoch, renew).finally(() => {
      if (this.busy !== work) return;
      this.busy = null;
      if (this.again) { this.again = false; void this.refresh(false); }
    });
    this.busy = work;
    return work;
  }
  private async check(epoch: number, renew: boolean) {
    const ownedAtStart = !!this.lease;
    const resuming = ownedAtStart && !this.reconciled;
    let checkingLease = true;
    // BFCache 복귀에서는 닫기 영수증을 받지 못했을 수 있어 판을 맞추기 전 입력을 잠근다.
    if (resuming) this.show("syncing");
    // 첫 응답을 기다리는 짧은 동안만 보드를 감춘다. 허브 장애에서는 로컬 편집을 연다.
    const opening = this.view.mode === "checking";
    const openingTimer = opening ? setTimeout(() => {
      if (this.valid(epoch) && this.view.mode === "checking") this.show("uncertain");
    }, 1500) : undefined;
    try {
      // 새 프로세스·계정 세대 확인 뒤에만 claim/renew한다. 신호 내용은 권한으로 쓰지 않는다.
      let renewedFirst = false;
      let status: WriterStatus;
      if (this.lease && (!this.token() || renew)) {
        try {
          status = await this.send("renew", { token: this.lease.token });
          if (!this.valid(epoch)) return;
          this.confirm(status);
          renewedFirst = true;
        } catch (error) {
          if (!this.valid(epoch)) return;
          if (errorCode(error) !== "writer_required") throw error;
          status = await this.send("status");
        }
      } else status = await this.send("status");
      checkingLease = false;
      if (!this.valid(epoch)) return;
      if (this.lease && (status.boot_id !== this.boot || status.account_epoch !== this.accountEpoch || status.writer?.generation !== this.lease.generation)) {
        if (status.boot_id !== this.boot && !status.writer) {
          // 재시작은 다른 브라우저로 넘김이 아니다. 미전송 연산과 편집 화면을 유지한다.
          this.lease = null;
          this.confirmedUntil = 0;
          this.prepared = false;
          this.needsSync = true;
        } else this.lose();
      }
      if (!status.writer) {
        // 넘겨준 탭은 자동으로 되찾지 않는다. 요청한 탭에 claim 기회를 남긴다.
        if (!this.mayClaim && !ownedAtStart) {
          if (this.retryClaimAt === null || Date.now() < this.retryClaimAt) return;
          this.mayClaim = true;
          this.retryClaimAt = null;
        }
        if (!this.localReady()) return;
        const granted = await this.send("claim");
        if (!this.valid(epoch)) return;
        this.confirm(granted);
        if ((!ownedAtStart || !this.reconciled) && this.view.mode !== "local_only") this.show("syncing");
        // 자동 claim은 창을 유지하고 이전 입력만 확정한다. 명시적 회수와 구별한다.
        if (!(await this.deps.settle(false))) { await this.failedStart(epoch, t("분리 캔버스 창을 닫아 주세요"), true); return; }
        if (!this.valid(epoch)) return;
        this.prepared = true;
        this.retryClaimDelay = 20_000;
        this.needsSync = false;
        await this.reconcile(epoch);
      } else if (this.lease && status.writer.generation === this.lease.generation) {
        if (!renewedFirst && performance.now() >= this.confirmedUntil) {
          const renewed = await this.send("renew", { token: this.lease.token });
          if (!this.valid(epoch)) return;
          this.confirm(renewed);
        }
        if (!this.prepared) {
          if (!(await this.deps.settle(false))) { await this.failedStart(epoch, t("분리 캔버스 창을 닫아 주세요"), true); return; }
          if (!this.valid(epoch)) return;
          this.prepared = true;
          this.retryClaimDelay = 20_000;
        }
        if (status.handoff && status.handoff.generation === this.lease.generation && status.handoff.tab_id !== this.tabId) {
          await this.give(epoch);
        } else if (this.needsSync || !this.reconciled) {
          this.needsSync = false;
          await this.reconcile(epoch);
        } else if (this.view.mode === "uncertain") this.show("writer");
      } else this.lose();
    } catch (error) {
      if (!this.valid(epoch)) return;
      if (["writer_busy", "writer_required", "writer_changed"].includes(errorCode(error) ?? "")) this.lose();
      else if (resuming && checkingLease && (error as { status?: number })?.status == null &&
        (error instanceof TypeError || (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name)))) {
        this.confirmedUntil = 0;
        this.show("uncertain"); // Keep the old lease for renew; offline editing remains local.
      }
      else if (this.view.mode === "syncing" || this.view.mode === "taking") await this.failedStart(epoch);
      else this.uncertain(); // 허브가 꺼져도 확정적으로 넘긴 적 없는 브라우저는 로컬 편집 가능.
    } finally { clearTimeout(openingTimer); }
  }
  private async give(epoch: number) {
    const lease = this.lease;
    if (!lease) return;
    this.show("giving");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    try {
      const saved = await Promise.race([
        (async () => {
          if (!(await this.deps.settle())) {
            if (!expired && this.valid(epoch)) this.deps.notice(t("분리 캔버스 창을 닫아 주세요"));
            return false;
          }
          if (expired || !this.valid(epoch)) return false;
          const result = await this.deps.sync(true);
          return result.status === "ready";
        })(),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => {
          expired = true;
          if (this.valid(epoch) && this.lease === lease) this.lose();
          resolve(false);
        }, 5000); }),
      ]);
      if (!this.valid(epoch) || expired || !saved || this.lease !== lease) {
        if (this.valid(epoch)) this.lose();
        return;
      }
      // release 응답이 유실되면 정상 넘김으로 표시하지 않는다. 본문에는 이 인계의 토큰만 싣는다.
      await this.send("release", { token: lease.token });
      if (this.valid(epoch) && !expired) this.lose(true);
    } catch { if (this.valid(epoch)) this.lose(); }
    finally { clearTimeout(timer); }
  }
  async startNotebook(id: string): Promise<void> {
    if (!this.active || !this.deps.eligible() || this.taking || this.busy) return;
    const epoch = this.epoch;
    const approval = await prepareNotebookStart(id, this.deps.settle);
    if (!this.valid(epoch)) return;
    if (!approval) {
      this.localStopped = false;
      this.localReason = undefined;
      await this.refresh();
      return;
    }
    this.startApproval = approval;
    this.localReason = undefined;
    try { await this.take(); }
    finally { this.startApproval = undefined; }
  }
  async take(): Promise<void> {
    if (!this.active || !this.deps.eligible() || this.taking || this.view.mode === "giving") return;
    if (!this.localReady()) return;
    this.localStopped = false;
    const epoch = ++this.epoch; // 진행 중 조회/맞추기의 늦은 응답도 이 요청을 덮지 못한다.
    const approvedBoot = this.boot, approvedAccountEpoch = this.accountEpoch;
    const recheckApproval = (status: WriterStatus) => {
      if (status.boot_id !== approvedBoot || status.account_epoch !== approvedAccountEpoch || status.writer) this.startApproval = undefined;
    };
    this.taking = true;
    this.lease = null;
    this.prepared = false;
    this.reconciled = false;
    this.confirmedUntil = 0;
    const retryLocal = this.view.mode === "local_only";
    if (!retryLocal) this.show("taking", false);
    try {
      const request = await this.send("request");
      if (!this.valid(epoch)) return;
      recheckApproval(request);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (!this.valid(epoch)) return;
        const status = await beforeDeadline(this.send("status"), deadline);
        if (!this.valid(epoch)) return;
        if (!status || Date.now() >= deadline) break;
        recheckApproval(status);
        if (!status.writer) {
          const grant = await this.send("claim");
          if (!this.valid(epoch)) return;
          if (grant.boot_id !== approvedBoot || grant.account_epoch !== approvedAccountEpoch) this.startApproval = undefined;
          this.confirm(grant);
          if (!(await this.deps.settle())) { await this.failedStart(epoch, t("분리 캔버스 창을 닫아 주세요")); return; }
          if (!this.valid(epoch)) return;
          this.prepared = true;
          this.retryClaimDelay = 20_000;
          this.pendingNotice = this.startApproval ? undefined : t("넘겨받았습니다");
          await this.reconcile(epoch);
          return;
        }
        await delay(Math.min(1000, Math.max(0, deadline - Date.now())));
      }
      // 기한 경계에서 정상 release가 끝났을 수 있다. 최종 조회가 실패하면 강제 성공도 알리지 않는다.
      const finalStatus = await beforeDeadline(this.send("status"), Date.now() + 1500);
      if (!this.valid(epoch)) return;
      if (!finalStatus) { await this.failedStart(epoch); return; }
      recheckApproval(finalStatus);
      const forced = !!finalStatus.writer;
      const grant = await this.send(forced ? "force" : "claim", forced ? { request_id: request.request_id } : {});
      if (!this.valid(epoch)) return;
      if (grant.boot_id !== approvedBoot || grant.account_epoch !== approvedAccountEpoch) this.startApproval = undefined;
      this.confirm(grant);
      if (!(await this.deps.settle())) { await this.failedStart(epoch, t("분리 캔버스 창을 닫아 주세요")); return; }
      if (!this.valid(epoch)) return;
      this.prepared = true;
      this.retryClaimDelay = 20_000;
      this.pendingNotice = this.startApproval ? undefined : forced ? t("강제로 넘겨받았습니다\n다른 브라우저의 마지막 편집은 그 브라우저를 다시 열 때 [옛 창] 탭으로 들어옵니다") : t("넘겨받았습니다");
      await this.reconcile(epoch);
    } catch { if (this.valid(epoch)) this.lose(); }
    finally { if (epoch === this.epoch) this.taking = false; }
  }
  releaseBeacon(send: (body: string, path?: string, account?: string) => void) {
    const token = this.lease?.token;
    const lease = this.token();
    const closing = lease ? buildSceneNotebookClose(lease) : null;
    this.epoch++;
    this.busy = null;
    this.taking = false;
    this.confirmedUntil = 0;
    this.prepared = false;
    this.reconciled = false;
    if (this.active && token) send(closing ?? JSON.stringify({ action: "release", token }), closing ? "/api/scenes/notebook/close" : "/api/scenes/writer", this.account);
  }
}

let view: WriterView = { mode: "disabled", handed: false, localCount: 0 };
const subscribers = new Set<() => void>();
export const getSceneWriterView = (): WriterView => view;
export const subscribeSceneWriter = (fn: () => void): (() => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; };
export const useSceneWriter = (): WriterView => useSyncExternalStore(subscribeSceneWriter, getSceneWriterView);
let client: SceneWriterClient | null = null;
let waitingForFeature = false;
let floatingStarted = false;
let flushPending: () => void = () => {};
export function setSceneWriterFlush(flush: () => void): () => void {
  flushPending = flush;
  return () => { if (flushPending === flush) flushPending = () => {}; };
}
export function signalSceneWriter(): void { void client?.refresh(); }
export function sceneWriterSuspended(): void { client?.uncertain(); }
export function sceneWriterAccountChanged(): void {
  if (!client) return;
  client.configure(false);
  client.configure(hubHasFeature(SCENE_WRITER_FEATURE) && !getApiPause());
}
export function takeSceneWriter(): void { void client?.take(); }
export async function startSceneNotebook(id: string): Promise<void> { await client?.startNotebook(id); }
const GENERATION_KEY = "mvhub.sceneLeaseGeneration";

/** 저장소 부팅 뒤 한 번 연결한다. 분리 창에는 토큰을 넘기지 않는다. */
export function startSceneWriter(): void {
  if (client || floatingStarted) return;
  if (!hubHasFeature(SCENE_WRITER_FEATURE)) {
    if (!waitingForFeature) {
      waitingForFeature = true;
      const off = subscribeHubFeatures(() => {
        if (!hubHasFeature(SCENE_WRITER_FEATURE)) return;
        off(); waitingForFeature = false; startSceneWriter();
      });
    }
    return;
  }
  if (isCanvasWindow()) {
    floatingStarted = true;
    const childWindow = window;
    const openingAccount = getAccountNamespace();
    let pendingResume: { account: string; generation: string } | null = null;
    let resuming = false;
    const paused = (value: boolean) => {
      view = { mode: value ? "away" : "local_only", handed: false, localCount: 0, floating: true };
      setHubCanvasPaused(value);
      subscribers.forEach((fn) => fn());
    };
    const resumeSceneLease = async (): Promise<boolean> => {
      const request = pendingResume;
      if (!request || resuming) return false;
      resuming = true;
      try {
        // 이전 입력을 이전 세대로 끝낸 뒤 새 메인과 맞춘다. 늦은 인계에는 새 세대를 붙이지 않는다.
        const saved = await settleSceneWrites(3000, () => flushWriterInput(flushPending));
        if (!saved || pendingResume !== request || request.account !== getAccountNamespace() || !hubHasFeature(SCENE_WRITER_FEATURE)) return false;
        try { childWindow.sessionStorage.setItem(GENERATION_KEY, request.generation); } catch { return false; }
        setSceneLeaseGeneration(request.account, request.generation);
        pendingResume = null;
        paused(false);
        return true;
      } finally { resuming = false; }
    };
    const enable = () => {
      if (!hubHasFeature(SCENE_WRITER_FEATURE)) {
        pendingResume = null;
        setHubCanvasPaused(false);
        view = { mode: "disabled", handed: false, localCount: 0 };
        subscribers.forEach((fn) => fn());
        return;
      }
      if (openingAccount !== getAccountNamespace()) { pendingResume = null; paused(true); return; }
      let generation: string | null = null;
      try { generation = childWindow.sessionStorage.getItem(GENERATION_KEY); } catch { /* 저장소 차단 */ }
      setSceneLeaseGeneration(getAccountNamespace(), generation);
    };
    subscribeHubFeatures(enable);
    enable();
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("mvhub-scene-lease");
    const rechecks = new Map<string, (ok: boolean) => void>();
    childWindow.addEventListener(APP_EVENTS.accountUpdated, () => {
      pendingResume = null;
      rechecks.forEach(resolve => resolve(false));
      rechecks.clear();
      paused(true);
    });
    setCanvasLeaseRecheck(async () => {
      if (!hubHasFeature(SCENE_WRITER_FEATURE)) return true;
      if (!channel) return false;
      const account = getAccountNamespace(), request = id();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await new Promise<boolean>(resolve => {
          rechecks.set(request, ok => resolve(ok && account === getAccountNamespace()));
          timer = setTimeout(() => resolve(false), 3000);
          channel.postMessage({ account, recheck: true, request });
        });
      } finally { clearTimeout(timer); rechecks.delete(request); }
    });
    if (channel) channel.onmessage = (event: MessageEvent<{ account: string; paused: boolean; generation?: string | null; recheck?: boolean; request?: string }>) => {
      if (!hubHasFeature(SCENE_WRITER_FEATURE) || event.data.account !== getAccountNamespace() || openingAccount !== getAccountNamespace()) return;
      if (event.data.recheck || event.data.request && !rechecks.has(event.data.request)) return;
      const checked = event.data.request ? rechecks.get(event.data.request) : undefined;
      if (!event.data.paused && event.data.generation !== sceneLeaseGeneration(`${event.data.account}::_none`)) {
        if (!event.data.generation) { checked?.(false); return; }
        pendingResume = { account: event.data.account, generation: event.data.generation };
        paused(true);
        void resumeSceneLease().then(ok => checked?.(ok));
        return;
      }
      pendingResume = null;
      if (event.data.paused) flushWriterInput(flushPending);
      paused(event.data.paused);
      checked?.(!event.data.paused);
    };
    setInterval(() => {
      if (pendingResume) { void resumeSceneLease(); return; }
      if (!window.opener || window.opener.closed) {
        const resume = () => {
          setHubCanvasPaused(false);
          if (view.mode === "away") {
            view = { mode: "local_only", handed: false, localCount: 0, floating: true };
            subscribers.forEach((fn) => fn());
          }
        };
        if (!navigator.locks?.query) {
          if (!isSceneWindow()) resume(); // 잠금 API가 없는 통째 창은 기존 로컬 복귀를 유지한다.
          return;
        }
        const account = getAccountNamespace();
        void navigator.locks.query().then(snapshot => {
          if (account === getAccountNamespace() && !pendingResume && !snapshot.held?.some(lock => lock.name === "mvhub-scene-writer")) resume();
        }).catch(() => {});
      }
    }, 1000);
    return;
  }
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("mvhub-scene-lease");
  let browserId: string;
  try { browserId = localStorage.getItem("mvhub.sceneBrowser") || id(); localStorage.setItem("mvhub.sceneBrowser", browserId); }
  catch { browserId = id(); }
  client = new SceneWriterClient({
    account: getAccountNamespace,
    eligible: () => hasProfileSceneWriter() && !getApiPause(),
    send: (account, body) => jsonFetch<WriterStatus>("/api/scenes/writer", { method: "POST", body: JSON.stringify(body), headers: { ...NOTEBOOK_PROTOCOL_HEADERS, [EXPECT_ACCOUNT_HEADER]: account }, signal: AbortSignal.timeout(5000) }),
    sync: (fresh, startApproval) => syncSceneNotebook({ fresh, startApproval }),
    settle: async (collectScenes = true) => {
      const deadline = Date.now() + 4500;
      if (!(await collectCanvasForWriter(4500, collectScenes))) return false;
      return settleSceneWrites(Math.max(0, deadline - Date.now()), () => flushWriterInput(flushPending));
    },
    lost: () => { flushWriterInput(flushPending); setAsidePendingWrites(); },
    generation: (account, generation) => {
      setSceneLeaseGeneration(account, generation);
      try { if (generation) sessionStorage.setItem(GENERATION_KEY, generation); else sessionStorage.removeItem(GENERATION_KEY); } catch { /* 저장소 차단은 임대의 근거가 아니다. */ }
    },
    changed: (next) => {
      if (blocked(next.mode)) flushWriterInput(flushPending);
      view = next;
      const paused = blocked(next.mode) || (hubHasFeature(SCENE_WRITER_FEATURE) && isNotebookWriteHeld(getAccountNamespace()));
      setHubCanvasPaused(paused);
      if (hasProfileSceneWriter()) channel?.postMessage({ account: getAccountNamespace(), paused, generation: sceneLeaseGeneration(`${getAccountNamespace()}::_none`) });
      subscribers.forEach((fn) => fn());
    },
    notice: flashMsg,
    names: (ids) => listScenes(null).filter((s) => ids.includes(s.id)).map((s) => s.name).join(", "),
    localCount: () => listScenes(null).filter((s) => s.localNotebookCopy === "upload_failed").length,
    canRetryLocal: canRetryLocalNotebook,
  }, browserId, id());
  let leaseCheckTurn = 0;
  window.addEventListener(APP_EVENTS.accountUpdated, () => { leaseCheckTurn += 1; });
  const recheckLease = async () => {
    if (!hubHasFeature(SCENE_WRITER_FEATURE)) return true;
    const account = getAccountNamespace(), turn = leaseCheckTurn;
    await client!.refresh(false, true);
    return account === getAccountNamespace() && turn === leaseCheckTurn && !!client!.token()
      && !blocked(view.mode) && !isNotebookWriteHeld(account);
  };
  setCanvasLeaseRecheck(recheckLease);
  if (channel) channel.onmessage = (event: MessageEvent<{ account: string; request?: string; recheck?: boolean }>) => {
    const { account, request } = event.data;
    if (!event.data.recheck || !request || account !== getAccountNamespace() || !hasProfileSceneWriter()) return;
    void recheckLease().then(ok => {
      if (account === getAccountNamespace() && hasProfileSceneWriter()) channel.postMessage({ account, request, paused: !ok,
        generation: sceneLeaseGeneration(`${account}::_none`) });
    });
  };
  subscribeNotebookWriteHold((account, held) => {
    if (!hubHasFeature(SCENE_WRITER_FEATURE) || account !== getAccountNamespace()) return;
    if (held) flushWriterInput(flushPending);
    const paused = blocked(view.mode) || held;
    setHubCanvasPaused(paused);
    if (hasProfileSceneWriter()) channel?.postMessage({ account, paused, generation: sceneLeaseGeneration(`${account}::_none`) });
  });
  setSceneNotebookTokenProvider(() => client?.token() ?? null);
  const configure = () => {
    leaseCheckTurn += 1;
    client!.configure(hubHasFeature(SCENE_WRITER_FEATURE) && !getApiPause());
    void client!.refresh(false);
  };
  subscribeHubFeatures(configure);
  subscribeApiPause(configure);
  subscribeProfileSceneWriter(() => { client!.canvasReturned(); configure(); });
  subscribeNotebookSyncResult((result) => {
    if (result.status === "waiting_token" && ["writer_required", "writer_changed", "writer_expired"].includes(result.reason ?? "")) {
      sceneWriterSuspended();
      signalSceneWriter();
    }
  });
  subscribeScenesPersisted(() => { if (client?.view.mode === "local_only") { client.localChanged(); signalSceneWriter(); } });
  setInterval(() => { void client?.refresh(false, true); }, 20_000);
  const resume = () => { if (document.visibilityState !== "hidden") { client?.resume(); configure(); } };
  window.addEventListener("pageshow", resume);
  window.addEventListener("focus", resume);
  window.addEventListener("online", resume);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (!client?.token()) return;
      flushWriterInput(flushPending);
      void syncSceneNotebook({ fresh: true });
    } else resume();
  });
  window.addEventListener("pagehide", event => {
    flushWriterInput(flushPending);
    if (event.persisted) return;
    client?.releaseBeacon((body, path, account) => {
      if (getApiPause()) return;
      if (path === "/api/scenes/notebook/close") {
        void jsonFetch(path, { method: "POST", body, keepalive: true, headers: { ...NOTEBOOK_PROTOCOL_HEADERS, [EXPECT_ACCOUNT_HEADER]: account! } }).catch(() => {});
      } else navigator.sendBeacon?.("/api/scenes/writer", new Blob([body], { type: "application/json" }));
    });
  });
  configure();
}
