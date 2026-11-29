import { describe, expect, it } from "vitest";
import { ModelNotAvailableError, ModelRetiredError, RelayError, outputText, resolveEndpoint } from "../../src/index.js";
import { relayWith } from "../fixtures/catalog.js";
import { json, mockFetch, relayError } from "./helpers.js";

// Model detail per the `?endpoint=` contract: the same shape, every route-derived field describing the asked endpoint.
const MODEL = "openai/gpt-5.5";
const route = (path: string, operation_id: string) => ({ method: "POST", path, operation_id, model_in_body: true, async_default: false, streams: true });
const chatDetail = (extra: Record<string, unknown> = {}) =>
  json(200, {
    name: MODEL,
    status: "active",
    endpoints: ["chat_completions", "responses"],
    endpoint: route("/v2/openai/v1/chat/completions", "openai_chat_completions"),
    request_schema: { type: "object", properties: { messages: { type: "array" } } },
    result_field: "choices",
    ...extra,
  });
const responsesDetail = (extra: Record<string, unknown> = {}) =>
  chatDetail({ endpoint: route("/v2/openai/v1/responses", "openai_responses"), request_schema: { type: "object", properties: { input: {} } }, result_field: "output", ...extra });
const RESPONSE = {
  id: "resp_1",
  object: "response",
  model: MODEL,
  status: "completed",
  output: [
    { type: "reasoning", summary: [] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello, " }, { type: "refusal", refusal: "x" }, { type: "output_text", text: "five words here." }] },
    { type: "function_call", name: "f", arguments: "{}" },
  ],
  usage: { input_tokens: 5, output_tokens: 6, total_tokens: 11 },
};

describe("endpoint option", () => {
  it("models.get sends ?endpoint= and caches each endpoint apart from the primary detail", async () => {
    const m = mockFetch(chatDetail(), responsesDetail());
    const relay = relayWith(m.fetch);
    const primary = await relay.models.get(MODEL);
    const resp = await relay.models.get(MODEL, { endpoint: "responses" });
    expect(await relay.models.get(MODEL, { endpoint: "responses" })).toBe(resp);
    expect(await relay.models.get(MODEL)).toBe(primary);
    expect(m.calls.map((c) => c.url)).toEqual([`http://relay.test/v2/models/${MODEL}`, `http://relay.test/v2/models/${MODEL}?endpoint=responses`]);
    expect(primary.endpoint?.path).toBe("/v2/openai/v1/chat/completions");
    expect(resp.endpoint?.path).toBe("/v2/openai/v1/responses");
  });

  it("run with endpoint: responses resolves that route and returns the Responses object as sent", async () => {
    const m = mockFetch(responsesDetail(), json(200, RESPONSE));
    const out = await relayWith(m.fetch).run(MODEL, { input: "Say hello in five words." }, { endpoint: "responses", mode: "direct" });
    expect(out).toEqual(RESPONSE);
    expect(outputText(out)).toBe("Hello, five words here.");
    expect(m.calls[0].url).toBe(`http://relay.test/v2/models/${MODEL}?endpoint=responses`);
    expect(m.calls[1]).toMatchObject({ method: "POST", url: "http://relay.test/v2/openai/v1/responses", body: { input: "Say hello in five words.", model: MODEL, mode: "direct" } });
    expect(m.calls[1].headers["idempotency-key"]).toBeUndefined();
    expect(m.calls[1].body).not.toHaveProperty("async");
  });

  it("without the option the detail is read with no query and the primary route is called", async () => {
    const m = mockFetch(chatDetail(), json(200, { choices: [] }));
    await relayWith(m.fetch).run(MODEL, { messages: [{ role: "user", content: "hi" }] });
    expect(m.calls[0].url).toBe(`http://relay.test/v2/models/${MODEL}`);
    expect(m.calls[1].url).toBe("http://relay.test/v2/openai/v1/chat/completions");
  });

  it("an endpoint the model does not list: the server's refusal surfaces as its typed error, nothing is submitted, nothing cached", async () => {
    const m = mockFetch(relayError(403, "MODEL_NOT_AVAILABLE"), relayError(403, "MODEL_NOT_AVAILABLE"));
    const relay = relayWith(m.fetch);
    await expect(relay.run("Qwen/qwen3-tts-flash", { input: "hi" }, { endpoint: "responses" })).rejects.toBeInstanceOf(ModelNotAvailableError);
    await expect(relay.models.get("Qwen/qwen3-tts-flash", { endpoint: "responses" })).rejects.toBeInstanceOf(ModelNotAvailableError);
    expect(m.calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  it("the same submit machinery: a retired model is refused before anything is sent", async () => {
    const m = mockFetch(responsesDetail({ status: "retired", endpoint: null }));
    await expect(relayWith(m.fetch).run(MODEL, { input: "x" }, { endpoint: "responses" })).rejects.toBeInstanceOf(ModelRetiredError);
    expect(m.calls).toHaveLength(1);
  });
});

describe("outputText", () => {
  it("joins output_text parts of message items only, in order; empty when none", () => {
    expect(outputText(RESPONSE)).toBe("Hello, five words here.");
    expect(outputText({ output: [{ type: "message", content: [{ type: "output_text", text: "a" }] }, { type: "message", content: [{ type: "output_text", text: "b" }] }] })).toBe("ab");
    expect(outputText({ output: [{ type: "function_call" }] })).toBe("");
    expect(outputText({ output: [] })).toBe("");
  });
});

describe("resolveEndpoint (public)", () => {
  it("returns the route; refuses retired and route-less details", () => {
    const endpoint = route("/v2/openai/v1/responses", "openai_responses");
    expect(resolveEndpoint(MODEL, { status: "active", endpoint } as never)).toBe(endpoint);
    expect(() => resolveEndpoint(MODEL, { status: "retired", endpoint } as never)).toThrow(ModelRetiredError);
    const e = (() => { try { resolveEndpoint(MODEL, { status: "active", endpoint: null } as never); } catch (x) { return x; } })();
    expect(e).toBeInstanceOf(RelayError);
    expect(e).not.toBeInstanceOf(ModelRetiredError);
  });
});
