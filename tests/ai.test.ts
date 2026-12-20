import assert from "node:assert/strict";
import test from "node:test";

test("retired model falls back to the next configured model", async (t) => {
  process.env.AI_BASE_URL = "https://openrouter.ai/api/v1";
  process.env.AI_MODEL = "retired-model:free,current-model:free";
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const { model } = JSON.parse(String(options.body));
    requested.push(model);
    if (model === "retired-model:free") return new Response("Gone", { status: 410 });
    return Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }] });
  });
  const { askJson, currentModel, ideaModels } = await import("../scripts/ai.ts");
  assert.deepEqual(await askJson("Return JSON", [{ type: "text", text: "Test" }], {}), { ok: true });
  assert.deepEqual(requested, ["retired-model:free", "current-model:free"]);
  assert.equal(currentModel(), "current-model:free");
  assert.deepEqual(ideaModels(), ["z-ai/glm-5.3:free", "current-model:free"]);
});

test("upstream rate limits try another free model and Gemma requests JSON objects", async (t) => {
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const { model, response_format } = JSON.parse(String(options.body));
    requested.push(model);
    if (model.startsWith("google/gemma-4-")) {
      assert.equal(response_format.type, "json_object");
      return Response.json({ error: { metadata: { limit_source: "upstream_provider_shared_pool" } } }, { status: 429 });
    }
    return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });
  const { askJson } = await import("../scripts/ai.ts");
  assert.deepEqual(await askJson("Return JSON", [{ type: "text", text: "Test" }], {},
    ["google/gemma-4-31b-it:free", "second:free"]), { ok: true });
  assert.deepEqual(requested, ["google/gemma-4-31b-it:free", "second:free"]);
});

test("account rate limit stops instead of retrying a shared quota", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({ error: { metadata: { limit_source: "openrouter_free_tier_per_minute" } } }, { status: 429 });
  });
  const { askJson } = await import("../scripts/ai.ts");
  await assert.rejects(askJson("Return JSON", [{ type: "text", text: "Test" }], {},
    ["first:free", "second:free"]), /openrouter_free_tier_per_minute/);
  assert.equal(requests, 1);
});
