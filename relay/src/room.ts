import { DurableObject } from "cloudflare:workers";
import { type Env, error, json, noContent, readBody, sameHash, sha256Hex } from "./util";
import { isPushEndpoint, MAX_PUSH_PAYLOAD, sendPush, type Subscription } from "./webpush";

type Role = "android" | "phone";
type Alert = "ok" | "offline" | "calls_down";
type Row = { seq: number; id: string; n: string; ct: string; at: number };

interface Health {
  seenAt: number;
  calls: "ok" | "down" | "off";
  battery: number;
  charging: boolean;
  /** When `calls` last became "down"; null while it is not. */
  downSince: number | null;
}

const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64 = /^[A-Za-z0-9_-]+$/;
const DAY = 24 * 3600 * 1000;
const KEEP_MS = 30 * DAY;
const MAX_WAITING = 5000;
const PAGE = 100;

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && B64.test(v);

/** One pairing: two phones, their encrypted queue, and the Android's health. */
export class Room extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly alertAfter: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.alertAfter = Number(env.ALERT_AFTER_MS) || 10 * 60 * 1000;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length === 2) return this.create(req);

    // Checked before touching storage, so guessing room ids never writes anything.
    if (!this.exists()) return error(404, "no_room");
    const role = await this.authenticate(req);
    if (!role) return error(401, "unauthorized");

    const action = `${req.method} ${parts.slice(3).join("/")}`;
    switch (action) {
      case "DELETE ": return role === "android" ? this.destroy() : error(403, "forbidden");
      case "POST messages": return this.post(req, role);
      case "GET messages": return this.list(url, role);
      case "POST ack": return this.ack(req, role);
      case "GET status": return this.status();
      case "GET ws": return this.openSocket(req, role);
      case "POST heartbeat": return role === "android" ? this.heartbeat(req) : error(403, "forbidden");
      case "PUT push": return role === "phone" ? this.subscribe(req, url) : error(403, "forbidden");
      case "DELETE push":
        if (role !== "phone") return error(403, "forbidden");
        this.set("push", null);
        return noContent();
      default: return error(404, "not_found");
    }
  }

  // --- pairing ---

  private exists(): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").toArray().length > 0;
  }

  private async create(req: Request): Promise<Response> {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const { androidTokenHash: a, phoneTokenHash: p } = body;
    if (typeof a !== "string" || typeof p !== "string" || !HASH.test(a) || !HASH.test(p) || a === p) return error(400, "bad_tokens");
    if (this.exists()) return error(409, "exists");
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      // Acknowledged rows keep their id but lose their content, so a late retry is still recognised.
      this.sql.exec(`CREATE TABLE messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, id TEXT NOT NULL,
        n TEXT NOT NULL, ct TEXT NOT NULL, at INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0, UNIQUE (recipient, id))`);
      this.sql.exec("CREATE INDEX waiting ON messages (recipient, acked, seq)");
      this.set("tokens", { android: a, phone: p });
    });
    await this.schedule();
    return json({ ok: true }, 201);
  }

  private async authenticate(req: Request): Promise<Role | null> {
    const header = req.headers.get("authorization");
    const offered = req.headers.get("sec-websocket-protocol")?.split(",").map((s) => s.trim()) ?? [];
    const token = header?.startsWith("Bearer ") ? header.slice(7) : offered.find((s) => s.startsWith("tok."))?.slice(4);
    if (!token) return null;
    const hash = await sha256Hex(token);
    const tokens = this.get<Record<Role, string>>("tokens");
    if (!tokens) return null;
    if (sameHash(hash, tokens.android)) return "android";
    return sameHash(hash, tokens.phone) ? "phone" : null;
  }

  private async destroy(): Promise<Response> {
    // The nudge makes a connected phone fetch and see the 404, even if its close event is slow.
    this.wake("phone");
    for (const ws of this.ctx.getWebSockets()) ws.close(4001, "unpaired");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return noContent();
  }

  // --- messages ---

  private async post(req: Request, from: Role): Promise<Response> {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const { id, n, ct, notify } = body;
    if (typeof id !== "string" || !UUID.test(id) || !text(n, 16) || !text(ct, 15000)) return error(400, "bad_message");
    // The body read above yields, and an unpair may have run meanwhile.
    if (!this.exists()) return error(404, "no_room");

    const to: Role = from === "android" ? "phone" : "android";
    const known = this.sql.exec<{ seq: number }>("SELECT seq FROM messages WHERE recipient=? AND id=?", to, id).toArray()[0];
    if (known) return json({ seq: known.seq, duplicate: true });
    if (this.waiting(to) >= MAX_WAITING) return error(507, "queue_full");
    const { seq } = this.sql
      .exec<{ seq: number }>("INSERT INTO messages (recipient,id,n,ct,at) VALUES (?,?,?,?,?) RETURNING seq", to, id, n, ct, Date.now())
      .one();
    this.wake(to);
    if (to === "phone" && notify === true) {
      const full = JSON.stringify({ t: "msg", seq, id, n, ct });
      this.ctx.waitUntil(this.push(full.length <= MAX_PUSH_PAYLOAD ? full : '{"t":"fetch"}'));
    }
    return json({ seq, duplicate: false });
  }

  private list(url: URL, to: Role): Response {
    const after = Number(url.searchParams.get("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) return error(400, "bad_after");
    const rows = this.sql
      .exec<Row>("SELECT seq,id,n,ct,at FROM messages WHERE recipient=? AND acked=0 AND seq>? ORDER BY seq LIMIT ?", to, after, PAGE + 1)
      .toArray();
    return json({ messages: rows.slice(0, PAGE), more: rows.length > PAGE });
  }

  private async ack(req: Request, to: Role): Promise<Response> {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    if (!Number.isSafeInteger(body.seq) || (body.seq as number) < 0) return error(400, "bad_seq");
    if (!this.exists()) return error(404, "no_room");
    this.sql.exec("UPDATE messages SET acked=1, n='', ct='' WHERE recipient=? AND acked=0 AND seq<=?", to, body.seq);
    return noContent();
  }

  private waiting(to: Role): number {
    return this.sql.exec<{ c: number }>("SELECT count(*) AS c FROM messages WHERE recipient=? AND acked=0", to).one().c;
  }

  private openSocket(req: Request, role: Role): Response {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return error(426, "upgrade_required");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [role]);
    const offered = req.headers.get("sec-websocket-protocol")?.split(",").map((s) => s.trim()) ?? [];
    const headers = offered.includes("bridge.v1") ? { "sec-websocket-protocol": "bridge.v1" } : undefined;
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  private wake(role: Role): void {
    for (const ws of this.ctx.getWebSockets(role)) {
      try {
        ws.send('{"op":"new"}');
      } catch {
        // Closing socket: that phone fetches when it reconnects.
      }
    }
  }

  webSocketClose(ws: WebSocket): void {
    try {
      ws.close();
    } catch {
      // Already closed.
    }
  }

  // --- health ---

  private async heartbeat(req: Request): Promise<Response> {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const { calls, battery, charging } = body;
    if ((calls !== "ok" && calls !== "down" && calls !== "off") || typeof charging !== "boolean" ||
        !Number.isInteger(battery) || (battery as number) < 0 || (battery as number) > 100) return error(400, "bad_heartbeat");
    if (!this.exists()) return error(404, "no_room");
    const now = Date.now();
    const downSince = calls === "down" ? (this.get<Health>("health")?.downSince ?? now) : null;
    this.set("health", { seenAt: now, calls, battery: battery as number, charging, downSince } satisfies Health);
    this.checkHealth(now);
    await this.schedule();
    return noContent();
  }

  private status(): Response {
    const h = this.get<Health>("health");
    return json({
      seenAt: h?.seenAt ?? null,
      online: h ? Date.now() - h.seenAt < this.alertAfter : false,
      calls: h?.calls ?? null, battery: h?.battery ?? null, charging: h?.charging ?? null,
      pending: this.waiting("android"),
    });
  }

  private checkHealth(now: number): void {
    const h = this.get<Health>("health");
    if (!h) return;
    const last = this.get<Alert>("alert") ?? "ok";
    let state: Alert = "ok";
    if (now - h.seenAt >= this.alertAfter) state = "offline";
    else if (h.downSince !== null) {
      if (now - h.downSince >= this.alertAfter) state = "calls_down";
      // Reachable again but calls are still down: not a recovery, so say nothing yet.
      else if (last !== "ok") return;
    }
    if (state === last) return;
    this.set("alert", state);
    this.ctx.waitUntil(this.push(JSON.stringify({ t: "health", state })));
  }

  private async schedule(): Promise<void> {
    const now = Date.now();
    const h = this.get<Health>("health");
    const due = [now + DAY];
    if (h) {
      due.push(h.seenAt + this.alertAfter);
      if (h.downSince !== null) due.push(h.downSince + this.alertAfter);
    }
    await this.ctx.storage.setAlarm(Math.min(...due.filter((t) => t > now)));
  }

  async alarm(): Promise<void> {
    if (!this.exists()) return;
    const now = Date.now();
    this.sql.exec("DELETE FROM messages WHERE at < ?", now - KEEP_MS);
    this.checkHealth(now);
    await this.schedule();
  }

  // --- notifications ---

  private async subscribe(req: Request, url: URL): Promise<Response> {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const keys = body.keys as Partial<Subscription["keys"]> | undefined;
    // Sizes of an uncompressed P-256 point (65 bytes) and a 16-byte secret.
    if (!isPushEndpoint(body.endpoint) || !text(keys?.p256dh, 87) || keys.p256dh.length !== 87 ||
        !text(keys?.auth, 22) || keys.auth.length !== 22) return error(400, "bad_subscription");
    if (!this.exists()) return error(404, "no_room");
    this.set("push", { sub: { endpoint: body.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }, subject: url.origin });
    return noContent();
  }

  private async push(payload: string): Promise<void> {
    const saved = this.get<{ sub: Subscription; subject: string }>("push");
    if (!saved) return;
    const status = await sendPush(saved.sub, payload, {
      publicKey: this.env.VAPID_PUBLIC_KEY, privateKey: this.env.VAPID_PRIVATE_KEY, subject: saved.subject,
    });
    if (status >= 200 && status < 300) return;
    console.warn("push failed", status);
    // The phone dropped this subscription. Leave a newer one alone.
    if ((status === 404 || status === 410) && this.exists() &&
        this.get<{ sub: Subscription }>("push")?.sub.endpoint === saved.sub.endpoint) this.set("push", null);
  }

  // --- small values ---

  private get<T>(k: string): T | null {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k=?", k).toArray()[0];
    return row ? (JSON.parse(row.v) as T) : null;
  }

  private set(k: string, v: unknown): void {
    if (v === null) this.sql.exec("DELETE FROM meta WHERE k=?", k);
    else this.sql.exec("INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)", k, JSON.stringify(v));
  }
}
