// Reads the board, saves new pins to data/pins.json and writes recipes for pins that don't have one
// yet into data/recipes.json. Runs in the GitHub Action every few hours; locally: `npm run sync`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Pin, Recipe } from "../lib/types.ts";
import { pinModels, NoModelError, ProviderUnavailableError, RateLimitError } from "./ai.ts";
import { boardPins, pinsFromLinks } from "./pinterest.ts";
import { extractRecipe, hasDishText, prepareRecipe, type RecipeSource } from "./recipe.ts";

const PINS = "data/pins.json";
const RECIPES = "data/recipes.json";
const EXTRA = "extra-pins.txt";
// Free AI tiers allow a few dozen requests an hour; the rest wait for the next run.
const MAX_PER_RUN = Number(process.env.MAX_RECIPES_PER_RUN) || 25;
// Stop starting new recipes after this long, so each run saves and publishes in a predictable time.
const STOP_AT = Date.now() + (Number(process.env.MAX_MINUTES) || 20) * 60_000;

const username = (process.env.PINTEREST_USERNAME || "").trim().replace(/^@/, "").toLowerCase();
const board = (process.env.PINTEREST_BOARD || "yumsum").trim().toLowerCase();
if (!username) {
  console.error("Set PINTEREST_USERNAME (in .env.local, or as a repository variable on GitHub).");
  process.exit(1);
}

const read = <T,>(file: string, fallback: T): T => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);
const write = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data, null, 1) + "\n");
mkdirSync("data", { recursive: true });

// 1. Pins: newest from the board first, then everything seen before, then older pins listed by hand.
const saved = read<Pin[]>(PINS, []);
const latest = await boardPins(username, board).catch((err) => {
  if (!saved.length) throw err;
  console.log("Board unavailable; processing saved pins until the next sync.", err.message);
  return [];
});
const known = new Set([...latest, ...saved].map((p) => p.id));
const extraLinks = existsSync(EXTRA)
  ? readFileSync(EXTRA, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
  : [];
const extra = (await pinsFromLinks(extraLinks, username)).filter((p) => !known.has(p.id));

const latestIds = new Set(latest.map((p) => p.id));
const pins = [...latest, ...saved.filter((p) => !latestIds.has(p.id)), ...extra];
write(PINS, pins);
console.log(`Pins: ${pins.length} (${pins.length - saved.length} new)`);

// 2. Recipes for pins that don't have one yet.
const recipes = read<Record<string, Recipe>>(RECIPES, {});
const todo = pins.filter((p) => !recipes[p.id]);
if (!process.env.AI_API_KEY) {
  console.log(`No AI_API_KEY set; skipping ${todo.length} recipes.`);
  process.exit(0);
}

let made = 0;
// Rotate large backlogs so a batch of unreadable pins cannot starve older ones.
const run = Number(process.env.GITHUB_RUN_NUMBER) || 1;
const offset = todo.length > MAX_PER_RUN ? ((run - 1) * MAX_PER_RUN) % todo.length : 0;
const batch = [...todo.slice(offset), ...todo.slice(0, offset)].slice(0, MAX_PER_RUN);
const prepared = await Promise.all(batch.map(prepareRecipe));
prepared.sort((a, b) => Number(b.textOnly) - Number(a.textOnly));
const textModels = pinModels(true);
const visionModels = pinModels(false);
const blocked = new Set<string[]>();

async function processSource(source: RecipeSource, candidates: string[]) {
  if (blocked.has(candidates)) return;
  const { pin } = source;
  const started = Date.now();
  try {
    const recipe = await extractRecipe(source, candidates);
    recipes[pin.id] = recipe;
    write(RECIPES, recipes);
    made++;
    const secs = Math.round((Date.now() - started) / 1000);
    console.log(`Pin ${pin.id} ${recipe.title_en}  [${candidates[0]}, ${secs}s]`);
  } catch (err) {
    // Account quota covers both queues. Provider limits only block this route.
    if (err instanceof RateLimitError && !err.upstream) throw err;
    if (err instanceof RateLimitError || err instanceof NoModelError || err instanceof ProviderUnavailableError) {
      blocked.add(candidates);
    }
    console.log(`Pin ${pin.id}: ${err instanceof Error ? err.message : err}`);
  }
}

for (const source of prepared) {
  if (Date.now() > STOP_AT) break;
  const { pin, textOnly } = source;
  try {
    await processSource(source, textOnly ? textModels : visionModels);
    // A named dish can still get an explicitly estimated recipe during a vision outage.
    // Empty video covers and generic captions stay pending for a later vision attempt.
    if (!textOnly && !recipes[pin.id] && Date.now() < STOP_AT && hasDishText(source)) {
      await processSource({ ...source, textOnly: true }, textModels);
    }
  } catch (err) {
    if (!(err instanceof RateLimitError)) throw err;
    console.log(`${err.message}; stopping until the next run.`);
    break;
  }
}
console.log(`Recipes: ${made} new, ${todo.length - made} still waiting.`);
