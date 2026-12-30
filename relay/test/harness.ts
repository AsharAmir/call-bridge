import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, Response as MfResponse } from "miniflare";

export const b64 = (n: number) => randomBytes(n).toString("base64url");
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const SETUP = "test-setup-code";
export const ORIGIN = "https://bridge.test";

const { x, y, d } = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
export const VAPID = {
  publicKey: Buffer.concat([Buffer.of(4), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]).toString("base64url"),
  privateKey: d!,
};

export interface Sent { url: string; headers: Record<string, string>; body: Buffer }

/** The real worker in the real runtime, with outgoing push requests captured instead of sent. */
export async function startRelay(alertAfterMs = 600_000) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
    bundle: true, format: "esm", write: false, external: ["cloudflare:workers"], target: "es2023",
  });
  const pushes: Sent[] = [];
  const replies: number[] = [];
  const mf = new Miniflare(convertV4MiniflareOptions({ name: "relay",
    modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: "2026-12-01",
    durableObjects: { ROOM: { className: "Room", useSQLite: true } },
    bindings: { SETUP_CODE: SETUP, VAPID_PUBLIC_KEY: VAPID.publicKey, VAPID_PRIVATE_KEY: VAPID.privateKey, ALERT_AFTER_MS: String(alertAfterMs) },
    serviceBindings: { ASSETS: () => new MfResponse("asset") },
    outboundService: async (req: any) => {
      pushes.push({ url: req.url, headers: Object.fromEntries(req.headers), body: Buffer.from(await req.arrayBuffer()) });
      return new MfResponse(null, { status: replies.shift() ?? 201 });
    },
  } as any));
  await mf.ready;
  const call = (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    mf.dispatchFetch(ORIGIN + path, {
      method,
      headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
      ...(opts.body === undefined ? {} : { body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) }),
    });
  const pair = async () => {
    const room = b64(16), android = b64(32), phone = b64(32);
    const res = await call("POST", "/v1/rooms", {
      headers: { "x-setup-code": SETUP }, body: { room, androidTokenHash: sha(android), phoneTokenHash: sha(phone) },
    });
    return { room, android, phone, status: res.status, base: `/v1/rooms/${room}` };
  };
  return { mf, call, pair, pushes, replies };
}
export type Relay = Awaited<ReturnType<typeof startRelay>>;

export const message = (over: Record<string, unknown> = {}) => ({ id: randomUUID(), n: b64(12), ct: b64(60), notify: false, ...over });

export async function until(check: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}
