import { createHmac } from "node:crypto";
import { loadConfig } from "./config.ts";

export type SessionPayload = {
  sub: string;
  role: "member" | "admin";
  exp?: number;
};

export function verifySessionToken(token: string, nowSec = Math.floor(Date.now() / 1000)): SessionPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [encodedPayload, signature] = parts;
  const config = loadConfig();
  const secret = config.sessionSecret || "dev-fallback-key";

  const expected = createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  if (signature !== expected) {
    return null;
  }

  let payload: SessionPayload;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as SessionPayload;
  } catch {
    return null;
  }

  if (!payload.sub) return null;
  if (payload.exp && payload.exp < nowSec) {
    return null;
  }
  return payload;
}

export function resolvePostLoginRedirect(nextUrl: string | undefined): string {
  if (!nextUrl) return "/dashboard";
  if (nextUrl.startsWith("/")) {
    return nextUrl;
  }
  return "/dashboard";
}
