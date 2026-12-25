import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import crypto from "node:crypto";

export interface UpstreamRouterTarget {
  baseUrl: string;
  apiKey: string;
  authHeader?: "bearer" | "x-api-key";
}

export interface LoopbackModelProxy {
  url: string;
  ephemeralKey: string;
  close(): Promise<void>;
}

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const ALLOWED_API_PATH_RE = /^\/v1\/(messages|chat\/completions|completions|models)(\/[A-Za-z0-9._:-]+)?$/;

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function validateProxyRequest(params: {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  ephemeralKey: string;
}): { ok: true; health?: boolean } | { ok: false; status: 401 | 404; error: string } {
  const pathname = (params.url ?? "/").split("?")[0];
  if (params.method === "HEAD" && pathname === "/health") {
    return { ok: true, health: true };
  }
  const givenKey =
    String(params.headers["x-api-key"] ?? "") ||
    String(params.headers.authorization ?? "").replace(/^Bearer\s+/i, "");

  if (!givenKey || !safeEqual(givenKey, params.ephemeralKey)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  if (!ALLOWED_API_PATH_RE.test(pathname)) {
    return { ok: false, status: 404, error: "path not allowed" };
  }
  return { ok: true };
}

export function buildUpstreamForwardHeaders(
  incomingHeaders: Record<string, string | string[] | undefined>,
  target: UpstreamRouterTarget,
  targetHost: string
): Record<string, string | string[]> {
  const forwardHeaders: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(incomingHeaders)) {
    const lower = k.toLowerCase();
    if (
      v === undefined ||
      HOP_HEADERS.has(lower) ||
      lower === "authorization" ||
      lower === "x-api-key"
    ) {
      continue;
    }
    forwardHeaders[k] = v;
  }
  forwardHeaders.host = targetHost;
  if (target.authHeader === "x-api-key") {
    forwardHeaders["x-api-key"] = target.apiKey;
  } else {
    forwardHeaders.authorization = `Bearer ${target.apiKey}`;
  }
  return forwardHeaders;
}

/**
 * Starts an ephemeral loopback proxy on 127.0.0.1 that injects the real upstream
 * API key on the host side while exposing only a random per-session key to sandboxed
 * coding agents so upstream credentials never enter candidate environments.
 */
export function startLoopbackModelProxy(
  target: UpstreamRouterTarget
): Promise<LoopbackModelProxy> {
  const parsedTarget = new URL(target.baseUrl);
  if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
    return Promise.reject(new Error("Upstream baseUrl must use http:// or https://"));
  }

  const ephemeralKey = crypto.randomBytes(24).toString("hex");
  const basePath = parsedTarget.pathname.replace(/\/+$/, "");
  const transport = parsedTarget.protocol === "https:" ? httpsRequest : httpRequest;

  const server: Server = createServer((req: IncomingMessage, res) => {
    const verdict = validateProxyRequest({
      method: req.method,
      url: req.url,
      headers: req.headers,
      ephemeralKey,
    });
    if (!verdict.ok) {
      res.writeHead(verdict.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: verdict.error }));
      return;
    }
    if (verdict.health) {
      res.writeHead(200);
      res.end();
      return;
    }

    const forwardHeaders = buildUpstreamForwardHeaders(req.headers, target, parsedTarget.host);

    const upstreamReq = transport(
      {
        protocol: parsedTarget.protocol,
        hostname: parsedTarget.hostname,
        port: parsedTarget.port || undefined,
        method: req.method,
        path: `${basePath}${req.url ?? "/"}`,
        headers: forwardHeaders,
        timeout: 120_000,
      },
      (upstreamRes) => {
        const resHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v !== undefined && !HOP_HEADERS.has(k.toLowerCase())) {
            resHeaders[k] = v;
          }
        }
        res.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream unavailable" }));
      }
    });

    req.pipe(upstreamReq);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to bind loopback proxy port"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        ephemeralKey,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
