import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import type { Handoff } from "../shared/handoff";

// Only the two main processes have access to the local encrypted private keys.
export type WireJob = Handoff & { sha256: string; sourceKey: string; targetKey?: string };
export const CHUNK = 2 * 1024 ** 2;
export function packetLength(bytes: number, index: number) {
  if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(index) || index < 0 || index * CHUNK >= bytes)
    throw new Error("转移进度无效");
  return Math.min(CHUNK, bytes - index * CHUNK);
}

export function exchangeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: publicKey.export({ format: "jwk" }).x!,
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

/** A fresh key pair per offer/acceptance. Retries use fresh IVs. The receipt
 * number, peers, target, revision and archive digest are bound to the key. */
export function protect(job: WireJob, secret: string, role: "send" | "receive") {
  const privateKey = createPrivateKey({ key: Buffer.from(secret, "base64"), type: "pkcs8", format: "der" });
  const own = createPublicKey(privateKey).export({ format: "jwk" }).x;
  const remote = role === "send" ? job.targetKey : job.sourceKey;
  if (!remote || !/^[a-zA-Z0-9_-]{43}$/.test(remote) || !own || own !== (role === "send" ? job.sourceKey : job.targetKey))
    throw new Error("交接密钥不匹配，请重新发送");
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "X25519", x: remote } });
  const shared = diffieHellman({ privateKey, publicKey });
  const info = Buffer.from(JSON.stringify(["Starweave Studio handoff 1", job.id, job.projectId, job.revision,
    job.source, job.target, job.sourceKey, job.targetKey, job.platform, job.arch, job.bytes, job.sha256]));
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(job.id), info, 32));
  shared.fill(0);
  const aad = (index: number) => Buffer.from("starweave-chunk-v1/" + index);
  return {
    seal(index: number, raw: Buffer) {
      if (role !== "send" || raw.length !== packetLength(job.bytes, index)) throw new Error("本机交接包已改变");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad(index));
      const bytes = cipher.update(raw);
      cipher.final();
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    open(index: number, packet: Buffer) {
      try {
        if (role !== "receive" || packet.length !== packetLength(job.bytes, index) + 28) throw new Error();
        const cipher = createDecipheriv("aes-256-gcm", key, packet.subarray(0, 12));
        cipher.setAAD(aad(index));
        cipher.setAuthTag(packet.subarray(12, 28));
        const raw = cipher.update(packet.subarray(28));
        cipher.final();
        return raw;
      } catch { throw new Error("加密分块校验失败，未导入项目"); }
    },
    destroy() { key.fill(0); },
  };
}
