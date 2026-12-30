// Prints fresh relay secrets in .dev.vars format. Run once per deployment and keep the output private.
import { generateKeyPairSync, randomInt } from "node:crypto";
const { x, y, d } = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const publicKey = Buffer.concat([Buffer.of(4), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]).toString("base64url");
// Typed by hand on the Android, so lowercase letters only and none that look alike (i, l, o).
const letters = "abcdefghjkmnpqrstuvwxyz";
const setupCode = Array.from({ length: 16 }, () => letters[randomInt(letters.length)]).join("");
console.log(`SETUP_CODE=${setupCode}\nVAPID_PUBLIC_KEY=${publicKey}\nVAPID_PRIVATE_KEY=${d}`);
