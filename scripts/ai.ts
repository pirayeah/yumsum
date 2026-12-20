// Any OpenAI-compatible chat API: NVIDIA's free tier by default, or Moonshot, OpenRouter, Hugging Face…
const BASE_URL = (process.env.AI_BASE_URL || "https://integrate.api.nvidia.com/v1").replace(/\/$/, "");
const OPENROUTER = BASE_URL === "https://openrouter.ai/api/v1";

// Tried in order. Unavailable (404) and retired (410) models are dropped for the rest of the run.
// Override with a comma-separated AI_MODEL.
const models = (
  process.env.AI_MODEL ||
  [
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  ].join(",")
)
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

export class RateLimitError extends Error {
  readonly upstream: boolean;
  constructor(message: string, upstream = false) {
    super(message);
    this.upstream = upstream;
  }
}
export class ProviderUnavailableError extends Error {}
/** No model on the list is usable with this key; retrying this run is pointless. */
export class NoModelError extends Error {}

export function currentModel() {
  return models[0];
}

/** Pantry ideas need only text, so free OpenRouter accounts can use an independent text model. */
export function ideaModels(): string[] {
  if (OPENROUTER && models.every((model) => model.endsWith(":free") || model === "openrouter/free")) {
    return [...new Set(["z-ai/glm-5.3:free", ...models])];
  }
  return [...models];
}

type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

function parseJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error(`AI returned no JSON: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(start, end + 1));
}

// Free tiers can take a few minutes per recipe (NVIDIA screens each answer before sending it).
const TIMEOUT_MS = 300_000;

async function rateLimit(res: Response): Promise<{ upstream: boolean; message: string }> {
  const body = await res.json().catch(() => null);
  const error = body?.error;
  const source = error?.metadata?.limit_source;
  const upstream = source === "upstream_provider_shared_pool" ||
    (typeof error?.message === "string" && /rate.limit(ed)? upstream/i.test(error.message));
  const label = typeof source === "string" && /^[a-z0-9_]{1,80}$/i.test(source) ? source :
    upstream ? "upstream_provider_shared_pool" : "unspecified";
  const provider = error?.metadata?.provider_name;
  const providerLabel = typeof provider === "string" && /^[a-z0-9 ._-]{1,64}$/i.test(provider)
    ? `, provider ${provider}` : "";
  const reset = res.headers.get("Retry-After");
  const retryLabel = reset && /^\d{1,8}$/.test(reset) ? `, retry after ${reset}s` : "";
  return { upstream, message: `AI rate limit reached (${label}${providerLabel}${retryLabel})` };
}

/**
 * Asks for a JSON object matching `schema`. Not every provider supports images or JSON schemas,
 * so on a 400 it retries with less: first without the schema, then without the image.
 */
export async function askJson(system: string, parts: Part[], schema: object, candidates = models): Promise<unknown> {
  const hasImage = parts.some((p) => p.type === "image_url");
  const attempts = [
    { image: true, schema: true },
    { image: true, schema: false },
    ...(hasImage ? [{ image: false, schema: false }] : []),
  ];

  let lastError = "";
  let busyRetries = 2;
  for (let i = 0; i < attempts.length; i++) {
    const a = attempts[i];
    if (candidates.length === 0) throw new NoModelError("None of the AI models are available for this key.");
    const model = candidates[0];
    const format = OPENROUTER && model.startsWith("google/gemma-4-")
      ? { type: "json_object" }
      : { type: "json_schema", json_schema: { name: "recipe", schema } };
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.AI_API_KEY}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({
        model,
        max_tokens: 16000,
        messages: [
          { role: "system", content: system },
          { role: "user", content: a.image ? parts : parts.filter((p) => p.type === "text") },
        ],
        ...(a.schema && { response_format: format }),
        ...(OPENROUTER && model === "z-ai/glm-5.3:free" && { reasoning: { effort: "low" } }),
      }),
    });
    if (res.status === 429) {
      const limit = await rateLimit(res);
      if (limit.upstream && candidates.length > 1) {
        console.log(`  (${model}: ${limit.message}; trying the next model)`);
        candidates.shift();
        busyRetries = 2;
        i = -1;
        continue;
      }
      throw new RateLimitError(limit.message, limit.upstream);
    }
    // A provider having a moment (e.g. "content safety screening is temporarily unavailable").
    if ((res.status === 502 || res.status === 503) && busyRetries-- > 0) {
      await new Promise((r) => setTimeout(r, 15_000));
      i--;
      continue;
    }
    if (res.status === 502 || res.status === 503) {
      if (OPENROUTER && candidates.length > 1) {
        console.log(`  (${model}: provider unavailable; trying the next model)`);
        candidates.shift();
        busyRetries = 2;
        i = -1;
        continue;
      }
      throw new ProviderUnavailableError(`AI provider temporarily unavailable (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    if (res.status === 404 || res.status === 410) {
      console.log(`  (model ${candidates.shift()} isn't available for this key; trying the next one)`);
      busyRetries = 2;
      i = -1; // start this model's attempts from the top
      continue;
    }
    if (res.status === 400 || res.status === 422) {
      lastError = await res.text();
      continue;
    }
    if (!res.ok) throw new Error(`AI error ${res.status}: ${(await res.text()).slice(0, 300)}`);

    const body = await res.json();
    const choice = body.choices?.[0];
    if (choice?.finish_reason === "length") throw new Error("AI ran out of room before finishing the recipe.");
    return parseJson(choice?.message?.content ?? "");
  }
  throw new Error(`AI rejected the request: ${lastError.slice(0, 300)}`);
}
