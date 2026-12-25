import { describe, expect, it } from "vitest";
import { buildUpstreamForwardHeaders, validateProxyRequest } from "../src/index.ts";

describe("packages/ai — loopback model router proxy", () => {
  it("enforces timing-safe ephemeral auth and allowlisted model API paths", () => {
    const key = "ephemeral-session-token-123456";

    expect(
      validateProxyRequest({
        method: "HEAD",
        url: "/health",
        headers: {},
        ephemeralKey: key,
      })
    ).toEqual({ ok: true, health: true });

    expect(
      validateProxyRequest({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: "Bearer wrong-key" },
        ephemeralKey: key,
      })
    ).toEqual({ ok: false, status: 401, error: "unauthorized" });

    expect(
      validateProxyRequest({
        method: "GET",
        url: "/v1/admin/keys",
        headers: { authorization: `Bearer ${key}` },
        ephemeralKey: key,
      })
    ).toEqual({ ok: false, status: 404, error: "path not allowed" });

    expect(
      validateProxyRequest({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { "x-api-key": key },
        ephemeralKey: key,
      })
    ).toEqual({ ok: true });
  });

  it("strips hop headers and injects real upstream credentials without leaking ephemeral key", () => {
    const headers = buildUpstreamForwardHeaders(
      {
        host: "127.0.0.1:54321",
        connection: "keep-alive",
        authorization: "Bearer ephemeral-key",
        "content-type": "application/json",
      },
      { baseUrl: "https://api.example.com", apiKey: "sk-real-secret-xyz", authHeader: "bearer" },
      "api.example.com"
    );

    expect(headers.authorization).toBe("Bearer sk-real-secret-xyz");
    expect(headers.host).toBe("api.example.com");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.connection).toBeUndefined();
    expect(headers["x-api-key"]).toBeUndefined();
  });
});
