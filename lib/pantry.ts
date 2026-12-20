import type { Ingredient, Recipe } from "./types";

const STAPLES = new Set([
  "salt", "water", "oil", "pepper", "black pepper", "ice",
  "نمک", "آب", "روغن", "فلفل", "فلفل سیاه", "یخ",
]);

/** Normalizes Persian and Arabic letter forms, half-spaces and common English plurals. */
export function norm(s: string): string {
  return s.normalize("NFKC")
    .toLowerCase()
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/[ً-ٟ]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .map((word) => {
      if (/^[a-z]+ies$/.test(word)) return word.slice(0, -3) + "y";
      if (/^[a-z]+(?:oes|ches|shes|xes|sses|zes)$/.test(word)) return word.slice(0, -2);
      if (/^[a-z]{3,}s$/.test(word) && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
      if (/^[\p{Script=Arabic}]{3,}ها$/u.test(word)) return word.slice(0, -2);
      return word;
    })
    .filter(Boolean)
    .join(" ");
}

/** Keep original ingredient names for AI requests and accept natural list separators. */
export function splitIngredients(text: string): string[] {
  const seen = new Set<string>();
  return text.split(/[,،؛;\n]+|\s+(?:و|and|&)\s+/i).map((part) => part.trim()).filter((part) => {
    const key = norm(part).replace(/ /g, "");
    if (key.length < 2 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function parseList(text: string): string[] {
  return splitIngredients(text).map(norm);
}

// Whole phrases support joined Persian words without matching inside unrelated words.
function containsPhrase(haystack: string, needle: string): boolean {
  const key = needle.replace(/ /g, "");
  if (!key) return false;
  const words = haystack.split(" ");
  for (let start = 0; start < words.length; start++) {
    let phrase = "";
    for (let end = start; end < words.length && phrase.length < key.length; end++) {
      phrase += words[end];
      if (phrase === key) return true;
    }
  }
  return false;
}

// Synonyms and overlapping names that must remain distinct, such as مرغ and تخم مرغ.
const FAMILIES = [
  ["egg", "تخم مرغ"],
  ["chicken", "مرغ", "گوشت مرغ"],
  ["apple", "سیب"],
  ["potato", "سیب زمینی"],
  ["sweet potato", "سیب زمینی شیرین"],
  ["eggplant", "aubergine", "بادمجان", "بادنجان"],
  ["tomato", "گوجه", "گوجه فرنگی"],
  ["tomato paste", "رب گوجه", "رب گوجه فرنگی"],
  ["milk", "شیر"],
  ["coconut milk", "شیر نارگیل"],
  ["almond milk", "شیر بادام"],
  ["soy milk", "شیر سویا"],
  ["butter", "کره"],
  ["peanut butter", "کره بادام زمینی"],
  ["almond butter", "کره بادام"],
  ["bell pepper", "sweet pepper", "فلفل دلمه", "فلفل دلمه ای"],
  ["zucchini", "courgette", "کدو سبز", "کدو مسمایی"],
  ["green onion", "spring onion", "scallion", "پیازچه"],
  ["onion", "پیاز"],
  ["baking powder", "بکینگ پودر", "بیکینگ پودر"],
  ["baking soda", "جوش شیرین"],
].map((family) => family.map(norm));

function familyFor(text: string): string[] | undefined {
  let best: string[] | undefined;
  let longest = 0;
  for (const family of FAMILIES) {
    for (const alias of family) {
      if (alias.length > longest && containsPhrase(text, alias)) {
        best = family;
        longest = alias.length;
      }
    }
  }
  return best;
}

function isStaple(ing: Ingredient): boolean {
  if (ing.unit === "pinch" || ing.unit === "to_taste") return true;
  return [ing.name_en, ing.name_fa].some((name) => STAPLES.has(norm(name)));
}

export function ingredientMatches(ing: Pick<Ingredient, "name_en" | "name_fa">, query: string): boolean {
  const term = norm(query);
  if (!term) return false;
  const family = familyFor(term);
  const aliases = family?.some((alias) => alias.replace(/ /g, "") === term.replace(/ /g, ""))
    ? family : [term];
  return [ing.name_en, ing.name_fa].map(norm).filter(Boolean).some((name) => {
    const nameFamily = familyFor(name);
    if (family && nameFamily && family !== nameFamily) return false;
    return aliases.some((alias) => containsPhrase(name, alias) || containsPhrase(alias, name));
  });
}

/** Search titles and the actual ingredient list in both languages. */
export function recipeMatchesSearch(
  titles: string[],
  ingredients: Pick<Ingredient, "name_en" | "name_fa">[],
  query: string,
): boolean {
  const terms = parseList(query);
  if (!terms.length) return true;
  const normalizedTitles = titles.map(norm);
  return terms.every((term) => {
    const family = familyFor(term);
    const exactFamily = family?.some((alias) => alias.replace(/ /g, "") === term.replace(/ /g, ""));
    return ingredients.some((ing) => ingredientMatches(ing, term)) ||
      normalizedTitles.some((title) => exactFamily
        ? familyFor(title) === family && containsPhrase(title, term)
        : title.replace(/ /g, "").includes(term.replace(/ /g, "")));
  });
}

export type Match = { id: string; have: number; total: number; matched: Ingredient[]; missing: Ingredient[] };

/** Rank by distinct specified ingredients first, then by the proportion available. */
export function rank(recipes: Record<string, Recipe>, have: string[]): Match[] {
  if (have.length === 0) return [];
  const out: (Match & { coveredQueries: number })[] = [];
  for (const [id, r] of Object.entries(recipes)) {
    const matched = r.ingredients.filter((ing) => have.some((term) => ingredientMatches(ing, term)));
    if (matched.length === 0) continue;
    const missing = r.ingredients.filter((ing) => !matched.includes(ing) && !isStaple(ing));
    const coveredQueries = have.filter((term) => matched.some((ing) => ingredientMatches(ing, term))).length;
    out.push({ id, have: matched.length, total: matched.length + missing.length, matched, missing, coveredQueries });
  }
  return out.sort((a, b) =>
    b.coveredQueries - a.coveredQueries ||
    b.have / b.total - a.have / a.total ||
    a.missing.length - b.missing.length,
  );
}
