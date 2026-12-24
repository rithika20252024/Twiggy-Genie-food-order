export const DIETS = new Set(["veg", "jain", "eggetarian", "nonveg"]);

const ALLERGEN_ALIASES = new Map([
  ["nuts", "tree_nut"],
  ["tree nuts", "tree_nut"],
  ["groundnut", "peanut"],
  ["milk", "dairy"],
  ["prawns", "shellfish"],
  ["prawn", "shellfish"]
]);

export function normalizeAllergen(value) {
  const normalized = String(value || "").trim().toLowerCase().replaceAll("-", " ");
  return ALLERGEN_ALIASES.get(normalized) || normalized;
}

export function normalizedAllergens(values = []) {
  return new Set(values.map(normalizeAllergen).filter(Boolean));
}

export function dietAllows(profileDiet, dish) {
  const diet = profileDiet || "veg";
  if (diet === "jain") return dish.veg_type === "veg" && dish.jain_friendly === true;
  if (diet === "veg") return dish.veg_type === "veg";
  if (diet === "eggetarian") return dish.veg_type === "veg" || dish.veg_type === "egg";
  return true;
}

export function allergenConflict(profileAllergens = [], dishAllergens = []) {
  const blocked = normalizedAllergens(profileAllergens);
  const dish = normalizedAllergens(dishAllergens);
  return [...dish].find((allergen) => blocked.has(allergen)) || null;
}

export function isDishAllowed(profile, dish) {
  if (!dietAllows(profile.diet, dish)) {
    return { ok: false, reason: `This dish is not compatible with your ${profile.diet} diet.` };
  }
  const conflict = allergenConflict(profile.allergens, dish.allergens);
  if (conflict) {
    return { ok: false, reason: `This dish contains your blocked allergen: ${conflict}.`, allergen: conflict };
  }
  return { ok: true };
}

export function safeProfile(profile = {}) {
  const diet = DIETS.has(profile.diet) ? profile.diet : "veg";
  return {
    diet,
    allergens: [...normalizedAllergens(profile.allergens || [])],
    city: String(profile.city || "Bengaluru"),
    budget: Number.isFinite(Number(profile.budget)) ? Number(profile.budget) : 500,
    address: profile.address || `${profile.city || "Bengaluru"} home`,
    lat: Number.isFinite(Number(profile.lat)) ? Number(profile.lat) : undefined,
    lng: Number.isFinite(Number(profile.lng)) ? Number(profile.lng) : undefined
  };
}
