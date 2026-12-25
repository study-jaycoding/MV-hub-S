import { graphNotesApi, type GraphNotesData, type GraphNotesPlace, type GraphNotesRead, type GraphNotesWrite } from "../../../api";
import { holdUnload } from "../../../lib/unloadGuard";

export const EMPTY_NOTES: GraphNotesData = { v: 1, items: [] };
export interface NotesState {
  data: GraphNotesData; ready: boolean; saving: boolean; dirty: boolean;
  corrupt: boolean; overLimit: boolean; error: "network" | "revision" | "account" | "restore" | null;
  reset: number;
}

// The queue belongs to the board, not its mounted view: A → B → A keeps draft and revision.
const sessions = new Map<string, GraphNotesSession>();
function pruneSessions() {
  const idle = [...sessions].filter(([, session]) => session.isIdle());
  for (const [key] of idle.slice(0, Math.max(0, idle.length - 20))) sessions.delete(key);
}
export function openGraphNotes(account: string, place: GraphNotesPlace): GraphNotesSession {
  const key = JSON.stringify([account, place.workspace_id, place.project, place.dir, place.view]);
  let session = sessions.get(key);
  if (!session) session = new GraphNotesSession(key, account, { ...place });
  sessions.delete(key); sessions.set(key, session);
  return session;
}

export class GraphNotesSession {
  private state: NotesState = { data: EMPTY_NOTES, ready: false, saving: false, dirty: false, corrupt: false, overLimit: false, error: null, reset: 0 };
  private revision: number | null = null;
  private generation = "";
  private remote: GraphNotesRead | null = null;
  private limitRejected: GraphNotesData | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private loading = false;
  private closeSent = false;
  private listeners = new Set<() => void>();
  private finishers = new Set<() => void>();
  constructor(private key: string, readonly account: string, readonly place: GraphNotesPlace) {}
  isIdle = () => !this.listeners.size && !this.finishers.size && !this.loading && this.timer === undefined
    && this.state.ready && !this.state.dirty && !this.state.saving && !this.state.error && !this.state.corrupt && !this.state.overLimit;
  snapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); pruneSessions(); }; };
  registerFinish = (finish: () => void) => { this.finishers.add(finish); return () => { finish(); this.finishers.delete(finish); pruneSessions(); }; };
  private publish(patch: Partial<NotesState>) {
    this.state = { ...this.state, ...patch };
    holdUnload(`캔버스:${this.key}`, this.state.dirty || this.state.saving);
    this.listeners.forEach(listener => listener());
  }
  async load() {
    if (this.loading || this.state.dirty || this.state.saving || (this.state.ready && this.state.error)) return;
    this.loading = true;
    const before = this.state.data, revision = this.revision;
    const unchanged = () => !this.state.dirty && !this.state.saving && this.state.data === before && this.revision === revision;
    try {
      const remote = await graphNotesApi.get(this.place, this.account);
      if (unchanged()) this.accept(remote);
    }
    catch (error) { if (unchanged()) this.failed(error); }
    finally { this.loading = false; pruneSessions(); }
  }
  private accept(remote: GraphNotesRead) {
    if (!remote.corrupt && (!remote.data || remote.data.v !== 1 || !Array.isArray(remote.data.items))) throw new Error("invalid_graph_notes");
    if (!remote.restore_generation) throw new Error("invalid_restore_generation");
    this.revision = remote.revision; this.generation = remote.restore_generation; this.remote = null;
    this.publish({ data: remote.data ?? EMPTY_NOTES, ready: true, dirty: false, corrupt: !!remote.corrupt,
      overLimit: !!remote.over_limit, error: null, reset: this.state.reset + 1 });
  }
  edit(data: GraphNotesData) {
    if (!this.state.ready || this.state.corrupt || data === this.state.data) return;
    this.closeSent = false;
    this.publish({ data, dirty: true });
    clearTimeout(this.timer); this.timer = undefined;
    if (!this.state.error) this.timer = setTimeout(() => { void this.flush(); }, 500);
  }
  private payload(): GraphNotesWrite {
    return { ...this.place, data: this.state.data, base_revision: this.revision, restore_generation: this.generation };
  }
  private failed(error: unknown, sent?: GraphNotesData) {
    const e = error as { status?: number; detail?: string; info?: Record<string, unknown> };
    let detail: unknown = e.info ?? e.detail;
    if (typeof detail === "string") { try { detail = JSON.parse(detail); } catch { /* plain error code */ } }
    const code = typeof detail === "object" && detail ? (detail as { code?: string }).code : detail;
    if ((e.status === 400 && code === "graph_notes_limit_exceeded") || e.status === 413) {
      this.limitRejected = sent ?? this.state.data;
      this.publish({ overLimit: true, error: null });
    } else if (e.status === 409 && code === "revision_conflict") {
      this.finishers.forEach(finish => finish());
      this.remote = detail as GraphNotesRead;
      if (this.remote.restore_generation !== this.generation) { this.publish({ error: "restore" }); return; }
      this.publish({ error: "revision", corrupt: !!this.remote.corrupt, overLimit: !!this.remote.over_limit });
    } else this.publish({ error: e.status === 409 ? (String(code).startsWith("restore_generation") ? "restore" : "account") : "network" });
  }
  async flush(keepalive = false) {
    if (!keepalive) { clearTimeout(this.timer); this.timer = undefined; }
    if (!this.state.dirty || this.state.saving || this.state.error || this.state.corrupt || !this.state.ready || this.state.data === this.limitRejected) return;
    const body = this.payload();
    if (keepalive) {
      if (this.closeSent || new TextEncoder().encode(JSON.stringify(body)).byteLength > 64 * 1024) return;
      clearTimeout(this.timer); this.timer = undefined;
      this.closeSent = true;
    }
    this.publish({ saving: true });
    try {
      const result = await graphNotesApi.put(body, this.account, keepalive);
      this.revision = result.revision;
      this.limitRejected = null;
      this.publish({ dirty: this.state.data !== body.data, overLimit: false });
    } catch (error) { this.failed(error, body.data); }
    finally { this.publish({ saving: false }); pruneSessions(); }
    if (this.state.dirty && !this.state.error && this.state.data !== this.limitRejected) {
      if (!keepalive) void this.flush();
      else if (this.timer === undefined) this.timer = setTimeout(() => { void this.flush(); }, 500);
    }
  }
  retry = () => {
    if (this.state.error !== "network") return;
    this.publish({ error: null });
    if (this.state.dirty) void this.flush(); else void this.load();
  };
  overwrite = () => {
    const remote = this.remote;
    if (this.state.error !== "revision" || !remote || remote.corrupt || remote.restore_generation !== this.generation) return;
    this.revision = remote.revision; this.remote = null;
    this.publish({ error: null }); void this.flush();
  };
  reload = () => {
    if (this.state.error !== "revision" || !this.remote) return;
    this.accept(this.remote);
  };
  close = (event?: BeforeUnloadEvent) => {
    this.finishers.forEach(finish => finish());
    if (event && (this.state.dirty || this.state.saving)) { event.preventDefault(); event.returnValue = ""; }
    void this.flush(true);
  };
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", event => sessions.forEach(session => session.close(event)));
  window.addEventListener("pagehide", () => sessions.forEach(session => session.close()));
}
