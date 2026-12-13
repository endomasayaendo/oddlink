import { X509Certificate } from "node:crypto";

// Shared by lib/env.ts (the app and operator commands) and drizzle.config.ts (`pnpm db:migrate`),
// so DATABASE_CA_CERT is read the same way everywhere. No path aliases or other imports: drizzle-kit
// loads this module through drizzle.config.ts.

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

export type CaCertResult = { ok: true; pem: string } | { ok: false; message: string };

/**
 * Accepts PEM text (real newlines, or literal "\n" for single-line settings) or the PEM base64
 * encoded as a whole. Returns the certificates as plain PEM. Messages never include the value.
 */
export function parseCaCert(raw: string): CaCertResult {
  let pem = raw.trim();
  if (!pem.includes("-----BEGIN")) {
    const compact = pem.replace(/\s+/g, "");
    pem = /^[A-Za-z0-9+/]+={0,2}$/.test(compact)
      ? Buffer.from(compact, "base64").toString("utf8")
      : "";
  }
  pem = pem.replace(/\\r\\n|\\n/g, "\n").replace(/\r\n/g, "\n");
  if (/PRIVATE KEY-----/.test(pem)) {
    return { ok: false, message: "must not contain a private key" };
  }
  const blocks = [...pem.matchAll(PEM_BLOCK)];
  if (blocks.length === 0) {
    return {
      ok: false,
      message: "must be a PEM certificate (-----BEGIN CERTIFICATE-----) or its base64 encoding",
    };
  }
  if (blocks.some((block) => block[1] !== "CERTIFICATE")) {
    return { ok: false, message: "must contain only CERTIFICATE blocks" };
  }
  for (const [block] of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      return { ok: false, message: "contains a certificate that cannot be parsed" };
    }
  }
  return { ok: true, pem: blocks.map(([block]) => block).join("\n") + "\n" };
}
