import type { Relay } from "./client.js";
import type { ModelDetail, ModelRow, OperationResponse, Schema, operations } from "./types.js";

const MODEL_CACHE_MS = 5 * 60_000;

/** The per-mode, per-source catalog `GET /v2/models` answers. */
export type ModelCatalog = Schema<"ModelsResponse">;
export type PricingResponse = Schema<"PricingResponse">;
export type TiersResponse = Schema<"TiersResponse">;
export type HealthResponse = OperationResponse<"health_get", 200>;
/** An API format a chat model is served in (`ModelDetail.endpoints`): `chat_completions` (its primary route) or `responses`. The `?endpoint=` query of `GET /v2/models/{model}`. */
export type ModelEndpointName = NonNullable<NonNullable<operations["models_get"]["parameters"]["query"]>["endpoint"]>;

export interface ModelGetOptions {
  /** Describe this endpoint instead of the primary one: `endpoint`, the schemas, the example and `result_field` are the asked endpoint's (sent as `?endpoint=`). An endpoint the model does not list is refused by the server (403 `MODEL_NOT_AVAILABLE`). */
  endpoint?: ModelEndpointName;
}

/** A model name as a path: the `/` stays literal (the route is `{model:path}`), every other reserved character is encoded. */
export const modelPath = (name: string) => "/v2/models/" + name.split("/").map(encodeURIComponent).join("/");

/** The catalog, read as your account when the client has a credential (what your tier and grants can run); the public catalog otherwise. `get()` is the SDK's one resolver of route, `model_in_body`, `async_default` and schemas. */
export class Models {
  readonly #relay: Relay;
  readonly #cache = new Map<string, { expires: number; detail: Promise<ModelDetail> }>();

  constructor(relay: Relay) {
    this.#relay = relay;
  }

  /** `GET /v2/models` flattened: every model listed under `auto`, once, optionally filtered by `tag` (e.g. `text-to-video`). */
  async list(opts: { tag?: string; signal?: AbortSignal } = {}): Promise<ModelRow[]> {
    const { data } = await this.#relay._http.request<ModelCatalog>("GET", "/v2/models", { signal: opts.signal });
    const seen = new Map<string, ModelRow>();
    for (const rows of Object.values(data.auto ?? {})) {
      for (const row of rows ?? []) if (!seen.has(row.name)) seen.set(row.name, row);
    }
    const all = [...seen.values()];
    return opts.tag ? all.filter((r) => r.tag === opts.tag) : all;
  }

  /**
   * `GET /v2/models/{name}` — route, request/response schema, example, pricing, status. Cached per client for 5 minutes.
   * An unknown name throws `ModelNotFoundError`; a retired model resolves with `status: "retired"`. With `endpoint`, the
   * route-derived fields describe that endpoint (cached apart from the primary one).
   */
  get(name: string, opts: ModelGetOptions = {}): Promise<ModelDetail> {
    const key = opts.endpoint ? `${name}\n${opts.endpoint}` : name;
    const now = Date.now();
    const hit = this.#cache.get(key);
    if (hit && hit.expires > now) return hit.detail;
    const query = opts.endpoint ? { endpoint: opts.endpoint } : undefined;
    const detail = this.#relay._http.request<ModelDetail>("GET", modelPath(name), { query }).then((r) => r.data);
    const entry = { expires: now + MODEL_CACHE_MS, detail };
    this.#cache.set(key, entry);
    detail.catch(() => {
      if (this.#cache.get(key) === entry) this.#cache.delete(key);
    });
    return detail;
  }
}

/** `GET /v2/pricing` (your account's view with a credential, public without) — list prices per mode and model, plus the `media_storage` per-file fees. */
export class Pricing {
  readonly #relay: Relay;
  constructor(relay: Relay) {
    this.#relay = relay;
  }
  async get(opts: { signal?: AbortSignal } = {}): Promise<PricingResponse> {
    return (await this.#relay._http.request<PricingResponse>("GET", "/v2/pricing", { signal: opts.signal })).data;
  }
}

/** `GET /v2/tiers`. */
export class Tiers {
  readonly #relay: Relay;
  constructor(relay: Relay) {
    this.#relay = relay;
  }
  async list(opts: { signal?: AbortSignal } = {}): Promise<TiersResponse> {
    return (await this.#relay._http.request<TiersResponse>("GET", "/v2/tiers", { signal: opts.signal })).data;
  }
}

/** `GET /v2/health` — `{ status, version, commit }`. */
export async function health(relay: Relay): Promise<HealthResponse> {
  return (await relay._http.request<HealthResponse>("GET", "/v2/health", { noAuth: true })).data;
}
