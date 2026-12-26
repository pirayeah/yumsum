import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pin, Recipe } from "../lib/types.ts";

const eggs = {
  title_en: "Eggs", title_fa: "تخم مرغ",
  ingredients: [{ name_en: "egg", name_fa: "تخم مرغ", amount: 2, unit: "piece" }],
  steps_en: ["Cook the eggs."], steps_fa: ["تخم مرغ را بپزید."],
};

function answer(value: unknown) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
}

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

test("usable written and measured recipe sources can use a text-only model", async (t) => {
  const pin: Pin = {
    id: "1", title: "", description: "", link: "https://example.test/recipe",
    image: "https://example.test/image.jpg", original: null, width: 100, height: 100, isVideo: false,
  };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url === pin.link) {
      const recipe = {
        "@type": "Recipe", name: "Eggs", recipeIngredient: ["2 eggs", "10 g butter"],
        recipeInstructions: ["Cook the eggs in butter."],
      };
      return new Response(`<script type="application/ld+json">${JSON.stringify(recipe)}</script>`, {
        headers: { "content-type": "text/html" },
      });
    }
    assert.ok(url.includes("/chat/completions"));
    calls++;
    const body = JSON.parse(String(options.body));
    assert.equal(body.model, "z-ai/glm-5.3:free");
    assert.ok(body.messages[1].content.every((part: { type: string }) => part.type === "text"));
    return answer(eggs);
  });
  const { prepareRecipe, extractRecipe } = await import("../scripts/recipe.ts");
  const written = await prepareRecipe(pin);
  assert.ok(written.textOnly);
  assert.equal((await extractRecipe(written, ["z-ai/glm-5.3:free"])).estimated, false);
  const measured = await prepareRecipe({ ...pin, link: null, description: "180 g biscuits, 70 g butter, 60 g sugar" });
  assert.ok(measured.textOnly);
  assert.equal((await extractRecipe(measured, ["z-ai/glm-5.3:free"])).estimated, true);
  assert.ok(!(await prepareRecipe({ ...pin, link: null })).textOnly);
  assert.equal(calls, 2);
});

test("image requests keep their photo when a provider rejects both formats", async (t) => {
  const { askJson, pinModels } = await import("../scripts/ai.ts");
  const vision = pinModels(false);
  assert.ok(vision.some((m) => m.startsWith("nvidia/")));
  assert.ok(vision.every((m) => m.endsWith(":free") || m === "openrouter/free"));
  assert.equal(vision.at(-1), "openrouter/free");
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const { model, messages } = JSON.parse(String(options.body));
    assert.equal(messages[1].content[0].type, "image_url");
    requested.push(model);
    if (model !== "openrouter/free") return new Response("Unsupported", { status: 422 });
    return answer(eggs);
  });
  const image = { type: "image_url" as const, image_url: { url: "data:image/jpeg;base64,AQ==" } };
  assert.deepEqual(await askJson("Test", [image], {}, ["vision:free", "openrouter/free"]), eggs);
  assert.deepEqual(requested, ["vision:free", "vision:free", "openrouter/free"]);
});

test("sync retries image-only pins and estimates named dishes during a vision outage", async (t) => {
  const cwd = process.cwd();
  const temp = mkdtempSync(join(tmpdir(), "pin-sync-"));
  const env = { ...process.env };
  t.after(() => {
    process.chdir(cwd);
    rmSync(temp, { recursive: true, force: true });
    process.env = env;
  });
  process.chdir(temp);
  process.env.PINTEREST_USERNAME = "test";
  process.env.AI_API_KEY = "test";
  process.env.MAX_RECIPES_PER_RUN = "10";
  const pins = ["", "Scrambled eggs", "#food #viral", "Omelette with cheese"].map((title, i) => ({
    id: String(i + 1), title, images: { "564x": { url: "https://example.test/egg.jpg", width: 20, height: 20 } },
  }));
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url.includes("/boards/")) return Response.json({ status: "success", data: { pins } });
    if (url.startsWith("https://example.test/")) return new Response("image", { headers: { "content-type": "image/jpeg" } });
    const { model, messages } = JSON.parse(String(options.body));
    requests.push(model);
    if (messages[1].content.some((p: { type: string }) => p.type === "image_url")) {
      return Response.json({ error: { metadata: { limit_source: "upstream_provider_shared_pool" } } }, { status: 429 });
    }
    if (requests.filter((m) => m === "z-ai/glm-5.3:free").length === 2) return answer({ ...eggs, steps_fa: [] });
    return answer(eggs);
  });
  await import("../scripts/sync.ts");
  const recipes: Record<string, Recipe> = JSON.parse(readFileSync("data/recipes.json", "utf8"));
  assert.deepEqual(Object.keys(recipes), ["2"]);
  assert.equal(recipes["2"].estimated, true);
  assert.equal(JSON.parse(readFileSync("data/pins.json", "utf8")).length, 4);
  assert.deepEqual(requests.slice(-3), ["openrouter/free", "z-ai/glm-5.3:free", "z-ai/glm-5.3:free"]);
});
