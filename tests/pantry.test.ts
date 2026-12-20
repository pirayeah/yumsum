import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { ingredientMatches, parseList, rank, recipeMatchesSearch, splitIngredients } from "../lib/pantry.ts";
import type { Ingredient, Recipe } from "../lib/types.ts";

const ingredient = (name_en: string, name_fa: string): Ingredient => ({
  name_en, name_fa, amount: 1, unit: "piece", note_en: "", note_fa: "",
  kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0,
});
const eggs = ingredient("eggs", "تخم‌مرغ");
const chicken = ingredient("chicken breast", "سینه مرغ");
const tomato = ingredient("cherry tomatoes", "گوجه فرنگی گیلاسی");
const eggplant = ingredient("eggplant", "بادمجان");
const potato = ingredient("potato", "سیب زمینی");
const apple = ingredient("apple", "سیب");

test("natural Persian and English lists keep ingredient phrases intact", () => {
  assert.deepEqual(parseList("تخم‌مرغ و گوجه؛ پياز، تخم مرغ"), ["تخم مرغ", "گوجه", "پیاز"]);
  assert.deepEqual(parseList("eggs and tomatoes; onion"), ["egg", "tomato", "onion"]);
  assert.deepEqual(splitIngredients("تخم‌مرغ و پياز"), ["تخم‌مرغ", "پياز"]);
});

test("ingredient search handles synonyms, plurals, and ambiguous compounds", () => {
  assert.ok(ingredientMatches(eggs, "تخممرغ"));
  assert.ok(ingredientMatches(tomato, "گوجه"));
  assert.ok(ingredientMatches(chicken, "مرغ"));
  assert.ok(ingredientMatches(eggplant, "بادنجان"));
  assert.ok(ingredientMatches(eggplant, "aubergine"));
  assert.ok(!ingredientMatches(eggs, "مرغ"));
  assert.ok(!ingredientMatches(eggplant, "egg"));
  assert.ok(!ingredientMatches(eggs, "eggplant"));
  assert.ok(!ingredientMatches(potato, "سیب"));
  assert.ok(!ingredientMatches(apple, "سیب زمینی"));
});

test("home search includes ingredients even when the recipe title differs", () => {
  assert.ok(recipeMatchesSearch(["پیتزا", "Pizza"], [tomato, chicken], "گوجه و مرغ"));
  assert.ok(recipeMatchesSearch(["پیتزا", "Pizza"], [chicken], "chicken"));
  assert.ok(!recipeMatchesSearch(["املت تخم مرغ"], [eggs], "مرغ"));
  assert.ok(!recipeMatchesSearch(["Eggplant dish"], [eggplant], "egg"));
  assert.ok(!recipeMatchesSearch(["پیتزا"], [tomato], "گوجه و مرغ"));
});

test("rank favors recipes containing more distinct requested ingredients", () => {
  const recipe = (ingredients: Ingredient[]): Recipe => ({
    title_en: "Recipe", title_fa: "دستور", category: "food", servings: 1,
    time_minutes: 10, ingredients, steps_en: [], steps_fa: [], estimated: false, source_url: null,
  });
  const recipes = {
    single: recipe([chicken]),
    both: recipe([chicken, tomato, potato, apple]),
    unrelated: recipe([eggs]),
  };
  const result = rank(recipes, parseList("مرغ و گوجه"));
  assert.deepEqual(result.map((match) => match.id), ["both", "single"]);
  assert.equal(result[0].matched.length, 2);
  assert.deepEqual(result[0].missing.map((ing) => ing.name_en), ["potato", "apple"]);
});

test("saved recipes can be found by Persian and English ingredients", () => {
  const recipes: Record<string, Recipe> = JSON.parse(readFileSync("data/recipes.json", "utf8"));
  for (const query of ["تخم مرغ", "گوجه", "پیاز", "پنیر", "eggs"]) {
    assert.ok(rank(recipes, parseList(query)).length > 0, query);
  }
});
