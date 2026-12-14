import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CapacityError,
  ERROR_CODE_CLASSES,
  IdempotencyKeyReusedError,
  ImageNoOutputError,
  InternalError,
  InvalidRequestError,
  KeyBudgetExhaustedError,
  KeyLimitReachedError,
  ModelNotFoundError,
  PermissionDeniedError,
  ProviderError,
  ProviderSchemaMismatchError,
  ProviderUnavailableError,
  RateLimitError,
  RelayAPIError,
  RelayInternalError,
  ScopeDeniedError,
  UpstreamError,
  UpstreamTimeoutError,
  ValidationError,
  errorFromResponse,
  parseRetryAfter,
} from "../../src/errors.js";

const h = (o: Record<string, string> = {}) => new Headers(o);
const envelope = (code: string | null, extra: Record<string, unknown> = {}) => ({
  detail: "d",
  error: { code, type: "authorization", source: "client", message: "m", request_id: "req_1", ...extra },
});

describe("errorFromResponse", () => {
  it("status picks the class, code refines it", () => {
    const e = errorFromResponse(402, envelope("KEY_BUDGET_EXHAUSTED"), h());
    expect(e).toBeInstanceOf(KeyBudgetExhaustedError);
    expect(e).toMatchObject({ status: 402, code: "KEY_BUDGET_EXHAUSTED", requestId: "req_1", detail: "d", message: "m" });
    expect(errorFromResponse(403, envelope("SCOPE_DENIED"), h())).toBeInstanceOf(ScopeDeniedError);
    expect(errorFromResponse(404, envelope("MODEL_NOT_FOUND"), h())).toBeInstanceOf(ModelNotFoundError);
    expect(errorFromResponse(422, envelope("IDEMPOTENCY_KEY_REUSED"), h())).toBeInstanceOf(IdempotencyKeyReusedError);
  });

  it("an unknown code degrades to the status class and keeps the code", () => {
    const e = errorFromResponse(403, envelope("SOMETHING_INVENTED_2099"), h());
    expect(e.constructor).toBe(PermissionDeniedError);
    expect(e.code).toBe("SOMETHING_INVENTED_2099");
  });

  it("null code → status class", () => {
    const e = errorFromResponse(503, envelope(null), h({ "retry-after": "7" }));
    expect(e.constructor).toBe(CapacityError);
    expect(e.code).toBeNull();
    expect(e.retryAfter).toBe(7);
  });

  it("a code never escapes its status: VALIDATION_ERROR at 400 stays InvalidRequestError", () => {
    const e = errorFromResponse(400, envelope("VALIDATION_ERROR"), h());
    expect(e.constructor).toBe(InvalidRequestError);
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(errorFromResponse(422, envelope("VALIDATION_ERROR"), h()).constructor).toBe(ValidationError);
  });

  it("provider codes at 500 throw their ProviderError subclass", () => {
    const cases = [
      ["UPSTREAM_ERROR", UpstreamError],
      ["PROVIDER_UNAVAILABLE", ProviderUnavailableError],
      ["PROVIDER_SCHEMA_MISMATCH", ProviderSchemaMismatchError],
      ["IMAGE_NO_OUTPUT", ImageNoOutputError],
    ] as const;
    for (const [code, Cls] of cases) {
      const e = errorFromResponse(500, envelope(code), h());
      expect(e.constructor, code).toBe(Cls);
      expect(e, code).toBeInstanceOf(ProviderError);
      expect(e, code).not.toBeInstanceOf(RelayInternalError);
      expect(e).toMatchObject({ status: 500, code });
    }
  });

  it("500 with INTERNAL_ERROR or no code stays RelayInternalError; a bare 502 is ProviderError", () => {
    const internal = errorFromResponse(500, envelope("INTERNAL_ERROR"), h());
    expect(internal.constructor).toBe(InternalError); // the code's own class, a RelayInternalError
    expect(internal).toBeInstanceOf(RelayInternalError);
    expect(internal).not.toBeInstanceOf(ProviderError);
    expect(errorFromResponse(500, envelope(null), h()).constructor).toBe(RelayInternalError);
    expect(errorFromResponse(500, null, h()).constructor).toBe(RelayInternalError);
    expect(errorFromResponse(502, envelope(null), h()).constructor).toBe(ProviderError);
    expect(errorFromResponse(502, "<html>bad gateway</html>", h()).constructor).toBe(ProviderError);
    expect(errorFromResponse(502, envelope("UPSTREAM_ERROR"), h()).constructor).toBe(UpstreamError);
  });

  it("unmapped status → RelayAPIError; 413 keeps FILE_TOO_LARGE", () => {
    const e = errorFromResponse(413, envelope("FILE_TOO_LARGE"), h());
    expect(e).toBeInstanceOf(RelayAPIError);
    expect(e.code).toBe("FILE_TOO_LARGE");
    expect(errorFromResponse(418, null, h()).constructor).toBe(RelayAPIError);
  });

  it("requestId falls back to X-Request-ID; non-JSON bodies keep a message", () => {
    const e = errorFromResponse(502, "<html>bad gateway</html>", h({ "x-request-id": "hdr_1" }));
    expect(e.requestId).toBe("hdr_1");
    expect(e.message).toContain("bad gateway");
  });

  it("OpenAI-shaped stream pre-first-chunk error maps from error.type", () => {
    const body = { error: { message: "slow", type: "worker_timeout", code: 504 } };
    const e = errorFromResponse(504, body, h({ "x-request-id": "r" }));
    expect(e).toBeInstanceOf(UpstreamTimeoutError);
    expect(e.code).toBeNull();
    expect(e.type).toBe("worker_timeout");
    expect(errorFromResponse(429, { error: { message: "x", type: "rate_limit_exceeded", code: 429 } }, h())).toBeInstanceOf(RateLimitError);
  });

  it("validation field list is carried in detail", () => {
    const detail = [{ loc: ["body", "prompt"], msg: "Field required", type: "missing" }];
    const e = errorFromResponse(422, { detail, error: { code: "VALIDATION_ERROR", type: "validation", source: "client", message: "1 error", request_id: "r" } }, h());
    expect(e.detail).toEqual(detail);
  });

  it("errorDetail carries error.detail beside the legacy detail (KEY_LIMIT_REACHED counts)", () => {
    const body = envelope("KEY_LIMIT_REACHED", { detail: { current_keys: 2, max_keys: 2 } });
    const e = errorFromResponse(403, { ...body, detail: "You have reached the maximum number of API keys for your tier (2/2)" }, h());
    expect(e).toBeInstanceOf(KeyLimitReachedError);
    expect(e.detail).toBe("You have reached the maximum number of API keys for your tier (2/2)");
    expect(e.errorDetail).toEqual({ current_keys: 2, max_keys: 2 });
    expect(errorFromResponse(402, envelope("KEY_BUDGET_EXHAUSTED"), h()).errorDetail).toBeNull();
    expect(errorFromResponse(502, "<html>bad gateway</html>", h()).errorDetail).toBeNull();
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("3")).toBe(3);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThanOrEqual(3);
  });
});

describe("generated code table", () => {
  it("every catalog code has an HTTP status in src/error-statuses.json", () => {
    const statuses = JSON.parse(readFileSync(new URL("../../src/error-statuses.json", import.meta.url), "utf8"));
    for (const code of Object.keys(ERROR_CODE_CLASSES)) expect(statuses[code]?.status ?? statuses[code], code).toBeTypeOf("number");
  });

  it("provider codes are documented at 500 and keep the ProviderError family", () => {
    const statuses = JSON.parse(readFileSync(new URL("../../src/error-statuses.json", import.meta.url), "utf8"));
    for (const code of ["UPSTREAM_ERROR", "PROVIDER_UNAVAILABLE", "PROVIDER_SCHEMA_MISMATCH", "IMAGE_NO_OUTPUT"] as const) {
      expect(statuses[code], code).toEqual({ status: 500, base: 502 });
      expect(ERROR_CODE_CLASSES[code].prototype, code).toBeInstanceOf(ProviderError);
    }
  });
});
