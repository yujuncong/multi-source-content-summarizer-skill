import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";

export interface SecretStore { get(key: string): Promise<string | undefined>; set(key: string, value: string): Promise<void>; }
export interface BaiduToken { accessToken: string; expiresIn: number; scope: string; }
interface OAuthOptions { clientId: string; clientSecret: string; redirectUri: string; secrets: SecretStore; fetch?: typeof globalThis.fetch; timeoutMs?: number; }

const tokenSchema = z.object({ access_token: z.string().min(1).max(16_384), refresh_token: z.string().min(1).max(16_384), expires_in: z.coerce.number().int().positive(), scope: z.string().min(1).max(4_096) }).passthrough();
function fail(code: string, message: string, retryable = false): AppError { return new AppError({ code, retryable, publicMessage: message }); }
function validInteger(value: number, minimum: number, maximum: number): boolean { return Number.isFinite(value) && Number.isInteger(value) && value >= minimum && value <= maximum; }
function parseRedirect(value: string): { url: URL; port: number } {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\//.test(value)) throw fail("BAIDU_CONFIG_INVALID", "Baidu OAuth redirect URI must be a registered 127.0.0.1 callback with a fixed port and path");
  let url: URL; try { url = new URL(value); } catch { throw fail("BAIDU_CONFIG_INVALID", "Baidu OAuth redirect URI is invalid"); }
  const port = Number(url.port);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !validInteger(port, 1, 65_535) || url.pathname === "/" || url.username || url.password || url.search || url.hash) throw fail("BAIDU_CONFIG_INVALID", "Baidu OAuth redirect URI must be a registered 127.0.0.1 callback with a fixed port and path");
  return { url, port };
}
export function verifyOAuthState(expected: string, actual: string): boolean { const expectedBytes = Buffer.from(expected); const actualBytes = Buffer.from(actual); const length = Math.max(expectedBytes.length, actualBytes.length, 1); const left = Buffer.alloc(length); const right = Buffer.alloc(length); expectedBytes.copy(left); actualBytes.copy(right); return timingSafeEqual(left, right) && expectedBytes.length === actualBytes.length; }

export class BaiduOAuth {
  private readonly fetch: typeof globalThis.fetch; private readonly timeoutMs: number; private readonly redirect: { url: URL; port: number };
  constructor(private readonly options: OAuthOptions) {
    if (!options.clientId.trim() || !options.clientSecret.trim()) throw fail("BAIDU_CONFIG_INVALID", "Baidu OAuth client ID and secret are required");
    this.timeoutMs = options.timeoutMs ?? 30_000; if (!validInteger(this.timeoutMs, 100, 300_000)) throw fail("BAIDU_CONFIG_INVALID", "Baidu OAuth timeout is invalid");
    this.redirect = parseRedirect(options.redirectUri); this.fetch = options.fetch ?? globalThis.fetch;
  }

  async authorize(openAuthorization: (url: string) => Promise<void> | void, signal: AbortSignal): Promise<BaiduToken> {
    if (signal.aborted) throw fail("BAIDU_ABORTED", "Baidu OAuth was cancelled");
    const state = randomBytes(32).toString("base64url");
    const code = await new Promise<string>((resolve, reject) => {
      let settled = false; let timer: NodeJS.Timeout;
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); server.close(); };
      const settleError = (value: AppError) => { if (settled) return; settled = true; cleanup(); reject(value); };
      const settleCode = (value: string) => { if (settled) return; settled = true; cleanup(); resolve(value); };
      const abort = () => settleError(fail("BAIDU_ABORTED", "Baidu OAuth was cancelled"));
      const server = createServer((request, response) => {
        if (settled) { response.writeHead(410).end("OAuth callback already consumed"); return; }
        const requestUrl = new URL(request.url ?? "/", this.redirect.url);
        if (requestUrl.pathname !== this.redirect.url.pathname) { response.writeHead(404).end(); return; }
        const suppliedState = requestUrl.searchParams.get("state") ?? "";
        if (!verifyOAuthState(state, suppliedState)) { response.writeHead(400).end("OAuth callback rejected"); return; }
        const returnedCode = requestUrl.searchParams.get("code") ?? "";
        if (!returnedCode) { response.writeHead(400).end("OAuth callback rejected"); return; }
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("Authorization received. You may close this window."); settleCode(returnedCode);
      });
      timer = setTimeout(() => settleError(fail("BAIDU_OAUTH_TIMEOUT", "Baidu OAuth callback timed out", true)), this.timeoutMs); timer.unref?.();
      signal.addEventListener("abort", abort, { once: true }); server.once("error", () => settleError(fail("BAIDU_OAUTH_FAILED", "Baidu OAuth callback server failed")));
      server.listen(this.redirect.port, "127.0.0.1", () => {
        const address = server.address(); if (!address || typeof address === "string" || address.address !== "127.0.0.1" || address.port !== this.redirect.port) { settleError(fail("BAIDU_OAUTH_FAILED", "Baidu OAuth callback server failed")); return; }
        const url = new URL("https://openapi.baidu.com/oauth/2.0/authorize"); url.searchParams.set("response_type", "code"); url.searchParams.set("client_id", this.options.clientId); url.searchParams.set("redirect_uri", this.redirect.url.toString()); url.searchParams.set("scope", "basic,netdisk"); url.searchParams.set("state", state);
        Promise.resolve().then(() => openAuthorization(url.toString())).catch(() => settleError(fail("BAIDU_OAUTH_FAILED", "Could not open Baidu authorization")));
      });
    });
    return this.exchange({ grant_type: "authorization_code", code, redirect_uri: this.redirect.url.toString() }, signal);
  }

  async refresh(signal: AbortSignal): Promise<BaiduToken> {
    if (signal.aborted) throw fail("BAIDU_ABORTED", "Baidu OAuth was cancelled");
    let refreshToken: string | undefined; try { refreshToken = await this.options.secrets.get("baidu.refreshToken"); } catch { throw fail("BAIDU_SECRET_STORE_FAILED", "Baidu credential storage failed"); }
    if (!refreshToken) throw fail("BAIDU_AUTH_REQUIRED", "Baidu Netdisk authorization is required"); return this.exchange({ grant_type: "refresh_token", refresh_token: refreshToken }, signal);
  }

  private async exchange(parameters: Record<string, string>, signal: AbortSignal): Promise<BaiduToken> {
    const url = new URL("https://openapi.baidu.com/oauth/2.0/token"); for (const [key, value] of Object.entries({ ...parameters, client_id: this.options.clientId, client_secret: this.options.clientSecret })) url.searchParams.set(key, value);
    let response: Response; try { response = await this.fetch(new Request(url, { method: "GET", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) })); } catch { if (signal.aborted) throw fail("BAIDU_ABORTED", "Baidu OAuth was cancelled"); throw fail("BAIDU_AUTH_FAILED", "Baidu OAuth token request failed", true); }
    if (!response.ok) throw fail("BAIDU_AUTH_FAILED", "Baidu OAuth token request failed", response.status === 429 || response.status >= 500);
    let raw: unknown; try { raw = await response.json(); } catch { throw fail("BAIDU_RESPONSE_INVALID", "Baidu OAuth returned an invalid response"); }
    const parsed = tokenSchema.safeParse(raw); if (!parsed.success || !parsed.data.scope.split(/[ ,]+/).includes("netdisk")) throw fail("BAIDU_RESPONSE_INVALID", "Baidu OAuth returned an invalid response");
    try { await this.options.secrets.set("baidu.refreshToken", parsed.data.refresh_token); } catch { throw fail("BAIDU_SECRET_STORE_FAILED", "Baidu credential storage failed"); }
    return { accessToken: parsed.data.access_token, expiresIn: parsed.data.expires_in, scope: parsed.data.scope };
  }
}
