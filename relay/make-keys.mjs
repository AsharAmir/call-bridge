// Prints fresh relay secrets in .dev.vars format. Run once per deployment and keep the output private.
import { generateKeyPairSync, randomBytes } from "node:crypto";
const { x, y, d } = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const publicKey = Buffer.concat([Buffer.of(4), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]).toString("base64url");
console.log(`SETUP_CODE=${randomBytes(15).toString("base64url")}\nVAPID_PUBLIC_KEY=${publicKey}\nVAPID_PRIVATE_KEY=${d}`);
