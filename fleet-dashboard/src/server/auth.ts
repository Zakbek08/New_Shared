import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Audit } from "./audit.ts";
import { ROLE_RANK, type Role, type Settings } from "./env.ts";

export interface Session { readonly oid: string; readonly role: Role; readonly exp: number }
declare module "express-serve-static-core" { interface Request { session?: Session } }

const b64 = (b: Buffer): string => b.toString("base64url");

export function sign(payload: object, secret: string): string {
  const body = b64(Buffer.from(JSON.stringify(payload)));
  return `${body}.${b64(createHmac("sha256", secret).update(body).digest())}`;
}
export function verify<T>(token: string | undefined, secret: string): T | null {
  if (!token) return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expect = createHmac("sha256", secret).update(body).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== expect.length || !timingSafeEqual(got, expect)) return null;
  try { return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T; } catch { return null; }
}

export function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? "").split(";")) { const i = part.indexOf("="); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}

/** Highest dashboard role granted by the token's Entra App Role values; null = no access. */
export function roleFromClaims(roles: readonly string[], map: Settings["roleValues"]): Role | null {
  let best: Role | null = null;
  for (const r of Object.keys(map) as Role[]) {
    if (map[r].some((v) => roles.includes(v)) && (best === null || ROLE_RANK[r] > ROLE_RANK[best])) best = r;
  }
  return best;
}

const SESSION_COOKIE = "fd_session";
const TX_COOKIE = "fd_tx";
const SESSION_TTL_S = 8 * 3600;

export function attachSession(s: Settings): RequestHandler {
  return (req, _res, next) => {
    const sess = verify<Session>(parseCookies(req.headers.cookie)[SESSION_COOKIE], s.sessionSecret);
    // Unknown role strings are rejected here: an unrecognised role must never compare as "high enough".
    if (sess && sess.exp > Math.floor(Date.now() / 1000) && Object.hasOwn(ROLE_RANK, sess.role)) req.session = sess;
    next();
  };
}

/** Role gate. Unauthenticated => 401, insufficient role => 403 (audited). */
export function requireRole(min: Role, audit: Audit): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.session) { res.status(401).json({ error: "authentication required" }); return; }
    if ((ROLE_RANK[req.session.role] ?? 0) < ROLE_RANK[min]) {
      audit({ event: "access.denied", actor: req.session.oid, role: req.session.role, path: req.path, outcome: "denied", detail: { required: min } });
      res.status(403).json({ error: "insufficient role" }); return;
    }
    next();
  };
}

export function setSessionCookie(res: Response, s: Settings, sess: Session): void {
  res.append("Set-Cookie", `${SESSION_COOKIE}=${encodeURIComponent(sign(sess, s.sessionSecret))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_S}${s.nodeEnv === "production" ? "; Secure" : ""}`);
}

export function authRouter(s: Settings, audit: Audit, express: typeof import("express")) {
  const r = express.Router();
  const secure = s.nodeEnv === "production" ? "; Secure" : "";
  const newSession = (oid: string, role: Role): Session => ({ oid, role, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S });

  r.get("/auth/login", (_req, res) => {
    if (s.devAuthBypass) {
      const sess = newSession("dev-sample-user", "admin");
      setSessionCookie(res, s, sess);
      audit({ event: "signin.success", actor: sess.oid, role: sess.role, outcome: "ok", detail: { method: "dev-bypass" } });
      res.redirect("/"); return;
    }
    const e = s.entra as NonNullable<Settings["entra"]>;
    const verifier = b64(randomBytes(32)), state = b64(randomBytes(16)), nonce = b64(randomBytes(16));
    const challenge = b64(createHash("sha256").update(verifier).digest());
    res.append("Set-Cookie", `${TX_COOKIE}=${encodeURIComponent(sign({ verifier, state, nonce, exp: Math.floor(Date.now() / 1000) + 600 }, s.sessionSecret))}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=600${secure}`);
    const q = new URLSearchParams({
      client_id: e.clientId, response_type: "code", redirect_uri: `${s.baseUrl}/auth/callback`, response_mode: "query",
      scope: "openid", state, nonce, code_challenge: challenge, code_challenge_method: "S256",
    });
    res.redirect(`https://login.microsoftonline.com/${encodeURIComponent(e.tenantId)}/oauth2/v2.0/authorize?${q}`);
  });

  r.get("/auth/callback", async (req, res) => {
    const fail = (why: string) => { audit({ event: "signin.failure", actor: null, role: null, outcome: "denied", detail: { reason: why } }); res.status(403).send("Sign-in failed."); };
    const e = s.entra;
    if (!e) { fail("entra-not-configured"); return; }
    const tx = verify<{ verifier: string; state: string; nonce: string; exp: number }>(parseCookies(req.headers.cookie)[TX_COOKIE], s.sessionSecret);
    if (!tx || tx.exp < Math.floor(Date.now() / 1000) || typeof req.query["state"] !== "string" || req.query["state"] !== tx.state || typeof req.query["code"] !== "string") { fail("bad-state"); return; }
    try {
      const tokenRes = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(e.tenantId)}/oauth2/v2.0/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(15000), redirect: "error",
        body: new URLSearchParams({ client_id: e.clientId, client_secret: e.clientSecret, grant_type: "authorization_code", code: req.query["code"], redirect_uri: `${s.baseUrl}/auth/callback`, code_verifier: tx.verifier }),
      });
      if (!tokenRes.ok) { fail(`token-http-${tokenRes.status}`); return; }
      const { id_token } = (await tokenRes.json()) as { id_token?: string };
      if (!id_token) { fail("no-id-token"); return; }
      const jwks = createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${encodeURIComponent(e.tenantId)}/discovery/v2.0/keys`));
      const { payload } = await jwtVerify(id_token, jwks, { issuer: `https://login.microsoftonline.com/${e.tenantId}/v2.0`, audience: e.clientId });
      if (payload["nonce"] !== tx.nonce) { fail("bad-nonce"); return; }
      const oid = typeof payload["oid"] === "string" ? payload["oid"] : null;
      const roles = Array.isArray(payload["roles"]) ? (payload["roles"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
      const role = roleFromClaims(roles, s.roleValues);
      if (!oid) { fail("no-oid"); return; }
      if (!role) { audit({ event: "signin.failure", actor: oid, role: null, outcome: "denied", detail: { reason: "no-app-role" } }); res.status(403).send("You are signed in but have no role for this dashboard."); return; }
      const sess = newSession(oid, role);
      res.append("Set-Cookie", `${TX_COOKIE}=; Path=/auth; Max-Age=0`);
      setSessionCookie(res, s, sess);
      audit({ event: "signin.success", actor: oid, role, outcome: "ok", detail: { method: "entra-oidc" } });
      res.redirect("/");
    } catch { fail("validation-error"); }
  });

  r.post("/auth/logout", (req, res) => {
    audit({ event: "signout", actor: req.session?.oid ?? null, role: req.session?.role ?? null, outcome: "ok" });
    res.append("Set-Cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });
  return r;
}
