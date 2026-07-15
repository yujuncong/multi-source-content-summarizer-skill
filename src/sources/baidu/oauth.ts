import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";

export interface SecretStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
}

export interface BaiduToken {
  accessToken: string;
  expiresIn: number;
  scope: string;
}

interface OAuthOptions {
  clientId: string;
  clientSecret?: string;
  secrets: SecretStore;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

const tokenSchema = z.object({
  access_token: z.string().min(1).max(16_384),
  refresh_token: z.string().min(1).max(16_384),
  expires_in: z.coerce.number().int().positive(),
  scope: z.string().min(1).max(4_096),
}).passthrough();

function fail(code: string, message: string, retryable = false): AppError {
  return new AppError({ code, retryable, publicMessage: message });
}

function combinedSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

export function verifyOAuthState(expected: string, actual: string): boolean {
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(actual);
  const length = Math.max(expectedBytes.length, actualBytes.length, 1);
  const left = Buffer.alloc(length);
  const right = Buffer.alloc(length);
  expectedBytes.copy(left);
  actualBytes.copy(right);
  return timingSafeEqual(left, right) && expectedBytes.length === actualBytes.length;
}

export class BaiduOAuth {
  private readonly fetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly authorizeEndpoint: string;
  private readonly tokenEndpoint: string;

  constructor(private readonly options: OAuthOptions) {
    if (!options.clientId.trim()) throw fail("BAIDU_CONFIG_INVALID", "Baidu OAuth client ID is required");
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.authorizeEndpoint = "https://openapi.baidu.com/oauth/2.0/authorize";
    this.tokenEndpoint = "https://openapi.baidu.com/oauth/2.0/token";
  }

  async authorize(openAuthorization: (url: string) => Promise<void> | void, signal: AbortSignal): Promise<BaiduToken> {
    const state = randomBytes(32).toString("base64url");
    let accepted = false;
    const callback = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
      const server = createServer((request, response) => {
        if (accepted) { response.writeHead(410).end("OAuth callback already consumed"); return; }
        const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
        if (requestUrl.pathname !== "/callback") { response.writeHead(404).end(); return; }
        const suppliedState = requestUrl.searchParams.get("state") ?? "";
        const code = requestUrl.searchParams.get("code") ?? "";
        if (!verifyOAuthState(state, suppliedState) || !code) {
          accepted = true;
          response.writeHead(400).end("OAuth callback rejected");
          server.close();
          reject(fail("BAIDU_OAUTH_STATE_INVALID", "Baidu OAuth callback validation failed"));
          return;
        }
        accepted = true;
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("Authorization received. You may close this window.");
        const address = server.address();
        server.close();
        if (!address || typeof address === "string") { reject(fail("BAIDU_OAUTH_FAILED", "Baidu OAuth callback failed")); return; }
        resolve({ code, redirectUri: `http://127.0.0.1:${address.port}/callback` });
      });
      const finish = (error: AppError) => { if (accepted) return; accepted = true; server.close(); reject(error); };
      const timer = setTimeout(() => finish(fail("BAIDU_OAUTH_TIMEOUT", "Baidu OAuth callback timed out", true)), this.timeoutMs);
      timer.unref?.();
      const abort = () => finish(fail("BAIDU_ABORTED", "Baidu OAuth was cancelled"));
      signal.addEventListener("abort", abort, { once: true });
      server.once("error", () => finish(fail("BAIDU_OAUTH_FAILED", "Baidu OAuth callback server failed")));
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") { finish(fail("BAIDU_OAUTH_FAILED", "Baidu OAuth callback server failed")); return; }
        const redirectUri = `http://127.0.0.1:${address.port}/callback`;
        const url = new URL(this.authorizeEndpoint);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("client_id", this.options.clientId);
        url.searchParams.set("redirect_uri", redirectUri);
        url.searchParams.set("scope", "basic,netdisk");
        url.searchParams.set("state", state);
        Promise.resolve(openAuthorization(url.toString())).catch(() => finish(fail("BAIDU_OAUTH_FAILED", "Could not open Baidu authorization")));
      });
      void callbackCleanup;
      function callbackCleanup(): void { clearTimeout(timer); signal.removeEventListener("abort", abort); }
      server.once("close", callbackCleanup);
    });
    return this.exchange({ grant_type: "authorization_code", code: callback.code, redirect_uri: callback.redirectUri }, signal);
  }

  async refresh(signal: AbortSignal): Promise<BaiduToken> {
    let refreshToken: string | undefined;
    try { refreshToken = await this.options.secrets.get("baidu.refreshToken"); }
    catch { throw fail("BAIDU_SECRET_STORE_FAILED", "Baidu credential storage failed"); }
    if (!refreshToken) throw fail("BAIDU_AUTH_REQUIRED", "Baidu Netdisk authorization is required");
    return this.exchange({ grant_type: "refresh_token", refresh_token: refreshToken }, signal);
  }

  private async exchange(parameters: Record<string, string>, signal: AbortSignal): Promise<BaiduToken> {
    const body = new URLSearchParams({ ...parameters, client_id: this.options.clientId });
    if (this.options.clientSecret) body.set("client_secret", this.options.clientSecret);
    let response: Response;
    try {
      response = await this.fetch(this.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        redirect: "error",
        signal: combinedSignal(signal, this.timeoutMs),
      });
    } catch {
      if (signal.aborted) throw fail("BAIDU_ABORTED", "Baidu OAuth was cancelled");
      throw fail("BAIDU_AUTH_FAILED", "Baidu OAuth token request failed", true);
    }
    if (!response.ok) throw fail("BAIDU_AUTH_FAILED", "Baidu OAuth token request failed", response.status === 429 || response.status >= 500);
    let raw: unknown;
    try { raw = await response.json(); } catch { throw fail("BAIDU_RESPONSE_INVALID", "Baidu OAuth returned an invalid response"); }
    const parsed = tokenSchema.safeParse(raw);
    if (!parsed.success || !parsed.data.scope.split(/[ ,]+/).includes("netdisk")) throw fail("BAIDU_RESPONSE_INVALID", "Baidu OAuth returned an invalid response");
    try { await this.options.secrets.set("baidu.refreshToken", parsed.data.refresh_token); }
    catch { throw fail("BAIDU_SECRET_STORE_FAILED", "Baidu credential storage failed"); }
    return { accessToken: parsed.data.access_token, expiresIn: parsed.data.expires_in, scope: parsed.data.scope };
  }
}
