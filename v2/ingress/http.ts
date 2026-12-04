import { Cookies, HttpServerResponse } from "effect/http";

export const noStore = { "Cache-Control": "no-store" };

export function jsonResponse(body: unknown, init?: ResponseInit): HttpServerResponse.HttpServerResponse {
  const headers = new Headers(init?.headers);
  const cookies = Cookies.fromSetCookie(headers.getSetCookie());
  headers.delete("set-cookie");
  return HttpServerResponse.jsonUnsafe(body, { ...init, headers, cookies, contentType: "application/json" });
}

export function appendCookies(headers: Headers, cookies: string[]): Headers {
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return headers;
}

export function withResponseHeaders(response: Response, headers: Headers): Response {
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function isReadRequest(request: Request): boolean {
  return request.method === "GET" || request.method === "HEAD";
}

export function pathUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

export function proxyHeaders(request: Request, trustedHeaders: Record<string, string>, allowed: readonly string[]): Headers {
  const headers = new Headers();
  for (const name of allowed) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(trustedHeaders)) headers.set(name, value);
  return headers;
}

export function jsonPost(url: URL, headers: Record<string, string>, body: unknown, redirect?: RequestInit["redirect"]): Request {
  return new Request(url, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect,
  });
}

export function extractRawPathname(rawUrl: string): string | null {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd < 0) return null;
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  if (pathStart < 0) return "/";
  const queryOrHash = rawUrl.search(/[?#]/);
  return queryOrHash >= pathStart ? rawUrl.slice(pathStart, queryOrHash) : rawUrl.slice(pathStart);
}

function unsafePathSegment(segment: string): boolean {
  return segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\") || segment.includes("\0");
}

export function resolveSafeProxyTarget(
  rawTargetPath: string,
  allowedPrefix: string,
  search: string,
  origin: string,
): URL | null {
  if (!rawTargetPath.startsWith("/") || rawTargetPath.startsWith("//")) return null;
  if (rawTargetPath.includes("\\") || rawTargetPath.includes("\0") || /%(?:2f|5c|00)/i.test(rawTargetPath)) {
    return null;
  }
  for (const seg of rawTargetPath.split("/")) {
    let decodedSeg: string;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (unsafePathSegment(decodedSeg)) return null;
    if (decodedSeg.includes("%")) {
      try {
        if (unsafePathSegment(decodeURIComponent(decodedSeg))) return null;
      } catch {
        // A validly single-encoded literal '%' (e.g. '%25ZZ' -> '%ZZ') is permitted.
      }
    }
  }

  const matchesPrefix = (path: string) => allowedPrefix === "" ? path.startsWith("/") : pathUnder(path, allowedPrefix);
  try {
    const decodedUrl = new URL(decodeURIComponent(rawTargetPath), origin);
    const targetUrl = new URL(`${rawTargetPath}${search}`, origin);
    if (decodedUrl.origin !== origin || targetUrl.origin !== origin) return null;
    if (!matchesPrefix(decodedUrl.pathname) || !matchesPrefix(targetUrl.pathname)) return null;
    return targetUrl;
  } catch {
    return null;
  }
}

export function resolveProxyTarget(pathname: string, rawPathname: string, prefix: string, upstream: string, url: URL) {
  const rawPath = pathUnder(rawPathname, prefix) ? rawPathname : pathname;
  const path = pathUnder(pathname, prefix) ? pathname : rawPath;
  // Check the raw path too, before relying on URL parsing that can normalize dot segments.
  if (!resolveSafeProxyTarget(upstream + rawPath.slice(prefix.length), upstream, url.search, url.origin)) return null;
  const targetPath = upstream + path.slice(prefix.length);
  const targetUrl = resolveSafeProxyTarget(targetPath, upstream, url.search, url.origin);
  return targetUrl ? { targetPath, targetUrl } : null;
}
