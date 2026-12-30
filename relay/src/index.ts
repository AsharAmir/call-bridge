import { type Env, error, json, sameHash, sha256Hex } from "./util";

export { Room } from "./room";

const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1") return env.ASSETS.fetch(req);
    if (parts[1] === "vapid" && parts.length === 2 && req.method === "GET") return json({ publicKey: env.VAPID_PUBLIC_KEY });
    if (parts[1] !== "rooms") return error(404, "not_found");

    if (parts.length === 2) {
      if (req.method !== "POST") return error(405, "method");
      // An unset code must never mean "open to everyone".
      const given = req.headers.get("x-setup-code") ?? "";
      if (!env.SETUP_CODE || !sameHash(await sha256Hex(given), await sha256Hex(env.SETUP_CODE))) return error(403, "setup_code");
      const room = await req.clone().json<{ room?: unknown }>().then((b) => b?.room, () => undefined);
      if (typeof room !== "string" || !ROOM_ID.test(room)) return error(400, "bad_room");
      return env.ROOM.get(env.ROOM.idFromName(room)).fetch(req);
    }
    const room = parts[2]!;
    if (!ROOM_ID.test(room)) return error(404, "not_found");
    return env.ROOM.get(env.ROOM.idFromName(room)).fetch(req);
  },
} satisfies ExportedHandler<Env>;
