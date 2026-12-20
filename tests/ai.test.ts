import assert from "node:assert/strict";
import test from "node:test";

test("retired model falls back to the next configured model", async (t) => {
  process.env.AI_MODEL = "retired-model,current-model";
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const { model } = JSON.parse(String(options.body));
    requested.push(model);
    if (model === "retired-model") return new Response("Gone", { status: 410 });
    return Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }] });
  });
  const { askJson, currentModel } = await import("../scripts/ai.ts");
  assert.deepEqual(await askJson("Return JSON", [{ type: "text", text: "Test" }], {}), { ok: true });
  assert.deepEqual(requested, ["retired-model", "current-model"]);
  assert.equal(currentModel(), "current-model");
});
