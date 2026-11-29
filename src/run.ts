import type { Relay } from "./client.js";
import { submit, type AsyncAccepted, type SubmitOptions } from "./submit.js";
import type { ModelEndpointName } from "./models.js";
import type { TaskProgress } from "./tasks.js";
import type { Schema } from "./types.js";

export type { AsyncAccepted, Uploadable } from "./submit.js";

export interface RunOptions extends SubmitOptions {
  /** Wait for an async task to finish (long-poll). Default `true`. `false` returns the `202` envelope instead. */
  wait?: boolean;
  /** Fires on status transitions of an async task only. */
  onProgress?: (p: TaskProgress) => void;
  /** Budget for waiting on an async task (default 20 min); per-attempt HTTP timeout of a sync call. */
  timeoutMs?: number;
  /**
   * The API format to call a chat model in (`ModelDetail.endpoints`). The route comes from
   * `models.get(model, { endpoint })`; omitted → the model's primary route.
   */
  endpoint?: ModelEndpointName;
}

/** The OpenAI Responses object, as the server sends it (`run(model, body, { endpoint: "responses" })`). */
export type ResponsesResponse = Schema<"OpenAIResponsesResponse">;

/** The text of a Responses object: every `output_text` part of its `message` items, joined in order. */
export function outputText(response: Pick<ResponsesResponse, "output">): string {
  let text = "";
  for (const item of response.output ?? []) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content as { type?: unknown; text?: unknown }[]) {
      if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
    }
  }
  return text;
}

/** The model's output: a sync route's response body, or a completed task's `result`. */
export type RunOutput = Record<string, unknown>;

/** True for the `202` envelope `run(..., { wait: false })` returns when the route answered async. */
export function isAccepted(v: RunOutput | AsyncAccepted): v is AsyncAccepted {
  return typeof (v as AsyncAccepted).task_id === "string" && typeof (v as AsyncAccepted).poll_url === "string" && (v as AsyncAccepted).status === "queued";
}

/**
 * Runs any model by name. The route, `model_in_body` and `async_default` come from `relay.models.get(model)`; a
 * retired or unknown model throws (`ModelRetiredError` / `ModelNotFoundError`) before anything is submitted.
 *
 * - sync route → the response body;
 * - async route (or `async: true`) → waits and returns the task's `result` (`TaskFailedError` on failure);
 * - async with `wait: false` → the `202` envelope (`AsyncAccepted`, with `replayed`) — narrow with `isAccepted()`;
 * - `endpoint: "responses"` → the Responses object (read its text with `outputText()`).
 *
 * Async submits carry an `Idempotency-Key` (yours, or a generated UUID) and are retried safely; sync calls never are.
 */
export async function run(relay: Relay, model: string, input: Record<string, unknown>, opts: RunOptions & { endpoint: "responses" }): Promise<ResponsesResponse>;
export async function run(relay: Relay, model: string, input: Record<string, unknown>, opts?: RunOptions & { wait?: true }): Promise<RunOutput>;
export async function run(relay: Relay, model: string, input: Record<string, unknown>, opts?: RunOptions): Promise<RunOutput | AsyncAccepted>;
export async function run(relay: Relay, model: string, input: Record<string, unknown>, opts: RunOptions = {}): Promise<RunOutput | AsyncAccepted | ResponsesResponse> {
  const res = await submit(relay, model, input, opts);
  if (res.kind === "sync") return res.data;
  if (opts.wait === false) return res.accepted;
  const task = await relay.tasks.wait(res.accepted.task_id, { timeoutMs: opts.timeoutMs, onProgress: opts.onProgress, signal: opts.signal });
  return (task.result ?? {}) as RunOutput;
}
