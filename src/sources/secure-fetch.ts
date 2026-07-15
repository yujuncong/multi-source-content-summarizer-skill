import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { AppError } from "../domain/errors.js";

export interface ResolvedAddress { address: string; family: number; }
export interface PinnedDialRequest { url: URL; address: string; family: 4 | 6; method: string; headers: Readonly<Record<string, string>>; signal: AbortSignal; timeoutMs: number; }
export type SecureResolver = (hostname: string) => Promise<ResolvedAddress[]>;
export type SecureDialer = (request: PinnedDialRequest) => Promise<Response>;
export interface SecureRequestOptions { method: string; headers: Readonly<Record<string, string>>; signal: AbortSignal; timeoutMs: number; }
export interface SecureTransport { request(url: URL, options: SecureRequestOptions): Promise<Response>; }

function transportError(code: string, message: string, retryable = false): AppError { return new AppError({ code, retryable, publicMessage: message }); }
function ipv4(value: string): number | undefined { const parts = value.split("."); if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return undefined; return parts.reduce((sum, part) => (sum * 256 + Number(part)) >>> 0, 0); }
function prefix4(value: number, base: string, bits: number): boolean { const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0; return (value & mask) === (ipv4(base)! & mask); }
function publicIpv4(value: number): boolean { return ![["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]].some(([base, bits]) => prefix4(value, base as string, bits as number)); }
function words6(input: string): number[] | undefined {
  const value = input.toLowerCase().split("%")[0]!; if (isIP(value) !== 6) return undefined; const sections = value.split("::"); if (sections.length > 2) return undefined;
  const parse = (part: string): number[] | undefined => { if (!part) return []; const output: number[] = []; for (const token of part.split(":")) { if (token.includes(".")) { const mapped = ipv4(token); if (mapped === undefined) return undefined; output.push(mapped >>> 16, mapped & 0xffff); } else { if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined; output.push(Number.parseInt(token, 16)); } } return output; };
  const left = parse(sections[0]!); const right = parse(sections[1] ?? ""); if (!left || !right) return undefined; const missing = 8 - left.length - right.length; if ((sections.length === 1 && missing !== 0) || (sections.length === 2 && missing < 1)) return undefined; return [...left, ...Array(missing).fill(0), ...right];
}
function embedded4(words: number[], offset: number): number { return ((words[offset]! << 16) | words[offset + 1]!) >>> 0; }
export function isPublicIp(address: string): boolean {
  const v4 = ipv4(address); if (v4 !== undefined) return publicIpv4(v4); const words = words6(address); if (!words) return false;
  const first32 = ((words[0]! << 16) | words[1]!) >>> 0; const first48 = `${words[0]!.toString(16)}:${words[1]!.toString(16)}:${words[2]!.toString(16)}`;
  if (words.slice(0, 6).every((word) => word === 0)) return false; // unspecified, loopback, and deprecated IPv4-compatible
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) return publicIpv4(embedded4(words, 6));
  if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0) return publicIpv4(embedded4(words, 6));
  if (first48 === "64:ff9b:1") return publicIpv4(embedded4(words, 6));
  if (words[0] === 0x2002) return publicIpv4(embedded4(words, 1));
  if (first32 === 0x20010000) return false; // Teredo is fail-closed
  if ((words[0]! & 0xe000) !== 0x2000) return false; // only global-unicast space after explicit transition handling
  if ((words[0] === 0x2001 && (words[1]! <= 0x01ff || words[1] === 0x0db8)) || words[0] === 0x3fff) return false;
  return true;
}

async function defaultDial(input: PinnedDialRequest): Promise<Response> {
  return await new Promise<Response>((resolve, reject) => {
    const requestFn = input.url.protocol === "https:" ? httpsRequest : httpRequest; const headers = { ...input.headers, host: input.url.host }; const hostname = input.url.hostname.replace(/^\[|\]$/g, "");
    const request = requestFn({ protocol: input.url.protocol, hostname, port: input.url.port || undefined, method: input.method, path: `${input.url.pathname}${input.url.search}`, headers, servername: input.url.protocol === "https:" && !isIP(hostname) ? hostname : undefined, lookup: ((_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, address: string, family: 4 | 6) => void) => callback(null, input.address, input.family)) as never, signal: input.signal }, (response) => {
      const responseHeaders = new Headers(); for (const [name, value] of Object.entries(response.headers)) { if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item); else if (value !== undefined) responseHeaders.set(name, String(value)); }
      const status = response.statusCode ?? 500; const noBody = input.method === "HEAD" || [101, 204, 205, 304].includes(status); if (noBody) response.resume(); const body = noBody ? null : Readable.toWeb(response) as ReadableStream; try { resolve(new Response(body, { status, statusText: response.statusMessage, headers: responseHeaders })); } catch { response.destroy(); reject(transportError("SECURE_TRANSPORT_FAILED", "Public response could not be created", true)); }
    });
    request.setTimeout(input.timeoutMs, () => request.destroy(transportError("SECURE_TRANSPORT_TIMEOUT", "Public request timed out", true))); request.once("error", (cause) => reject(cause instanceof AppError ? cause : transportError("SECURE_TRANSPORT_FAILED", "Public request failed", true))); request.end();
  });
}

export class PinnedHttpTransport implements SecureTransport {
  private readonly resolve: SecureResolver; private readonly dial: SecureDialer;
  constructor(options: { resolve?: SecureResolver; dial?: SecureDialer } = {}) { this.resolve = options.resolve ?? (async (hostname) => await dnsLookup(hostname, { all: true, verbatim: true })); this.dial = options.dial ?? defaultDial; }
  async request(url: URL, options: SecureRequestOptions): Promise<Response> {
    if (!["GET", "HEAD"].includes(options.method) || !Number.isInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 300_000 || !["http:", "https:"].includes(url.protocol) || url.username || url.password || (url.port && !((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")))) throw transportError("SECURE_TRANSPORT_BLOCKED", "Public request target was rejected");
    if (options.signal.aborted) throw transportError("SECURE_TRANSPORT_ABORTED", "Public request was cancelled"); const deadline = Date.now() + options.timeoutMs; const deadlineController = new AbortController(); const timeoutError = transportError("SECURE_TRANSPORT_TIMEOUT", "Public request timed out", true); const timer = setTimeout(() => deadlineController.abort(timeoutError), options.timeoutMs); timer.unref(); const combined = AbortSignal.any([options.signal, deadlineController.signal]); const cleanup = () => clearTimeout(timer);
    try {
      const hostname = url.hostname.replace(/^\[|\]$/g, ""); let addresses: ResolvedAddress[]; if (isIP(hostname)) addresses = [{ address: hostname, family: isIP(hostname) }]; else addresses = await this.boundedResolve(hostname, combined);
      if (addresses.length === 0 || addresses.length > 16 || addresses.some((item) => (item.family !== 4 && item.family !== 6) || isIP(item.address) !== item.family || !isPublicIp(item.address))) throw transportError("SECURE_TRANSPORT_BLOCKED", "Public request target was rejected");
      let lastError: unknown; for (const selected of addresses) { if (combined.aborted) throw combined.reason; const remaining = deadline - Date.now(); if (remaining <= 0) throw timeoutError; try { const response = await this.awaitSignal(this.dial({ url: new URL(url), address: selected.address, family: selected.family as 4 | 6, method: options.method, headers: options.headers, signal: combined, timeoutMs: remaining }), combined); return this.withDeadline(response, combined, options.signal, cleanup, timeoutError); } catch (cause) { lastError = cause; if (combined.aborted) throw combined.reason; } } throw lastError ?? transportError("SECURE_TRANSPORT_FAILED", "Public request failed", true);
    } catch (cause) { cleanup(); if (cause instanceof AppError && cause.code === "SECURE_TRANSPORT_DNS_FAILED") throw cause; if (deadlineController.signal.aborted) throw timeoutError; if (options.signal.aborted) throw transportError("SECURE_TRANSPORT_ABORTED", "Public request was cancelled"); if (cause instanceof AppError) throw cause; throw transportError("SECURE_TRANSPORT_FAILED", "Public request failed", true); }
  }
  private async boundedResolve(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]> { return await new Promise((resolve, reject) => { let done = false; const finish = (error?: unknown, value?: ResolvedAddress[]) => { if (done) return; done = true; signal.removeEventListener("abort", abort); if (error) reject(error); else resolve(value!); }; const abort = () => finish(signal.reason instanceof AppError && signal.reason.code === "SECURE_TRANSPORT_TIMEOUT" ? transportError("SECURE_TRANSPORT_DNS_FAILED", "Public request target could not be resolved", true) : signal.reason); signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) { abort(); return; } void this.resolve(hostname).then((value) => finish(undefined, value), () => finish(transportError("SECURE_TRANSPORT_DNS_FAILED", "Public request target could not be resolved", true))); }); }
  private async awaitSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> { return await new Promise<T>((resolve, reject) => { let done = false; const finish = (error?: unknown, value?: T) => { if (done) return; done = true; signal.removeEventListener("abort", abort); if (error) reject(error); else resolve(value!); }; const abort = () => finish(signal.reason); signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) { abort(); return; } void promise.then((value) => finish(undefined, value), (error) => finish(error)); }); }
  private withDeadline(response: Response, signal: AbortSignal, callerSignal: AbortSignal, cleanup: () => void, timeoutError: AppError): Response { if (!response.body) { cleanup(); return response; } const reader = response.body.getReader(); let ended = false; const finish = () => { if (ended) return; ended = true; cleanup(); signal.removeEventListener("abort", abort); }; let streamController: ReadableStreamDefaultController<Uint8Array>; const abort = () => { if (ended) return; const error = callerSignal.aborted ? transportError("SECURE_TRANSPORT_ABORTED", "Public request was cancelled") : signal.reason instanceof AppError ? signal.reason : timeoutError; streamController.error(error); void reader.cancel(error).catch(() => undefined); finish(); }; const body = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort(); }, async pull(controller) { if (ended) return; try { const result = await reader.read(); if (ended) return; if (result.done) { controller.close(); finish(); } else controller.enqueue(result.value); } catch (cause) { if (ended) return; controller.error(cause); finish(); } }, async cancel(reason) { try { await reader.cancel(reason); } finally { finish(); } } }); return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }); }
}
