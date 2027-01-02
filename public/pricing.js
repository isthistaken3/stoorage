/**
 * What paid storage costs. The only copy of the formula: the server and the page both import this file, and the server
 * always works the price out again for itself. Nothing here decides what someone is charged or given.
 *
 *   price in dollars = 1 + 6.99 * ((GB - 50) / 950) ^ 0.85
 *
 * So 50 GB is $1.00 and 1 TB is $7.99, and the same curve carries on to 1.5 TB. Anyone who needs more is asked to get in
 * touch. Square's guide says a subscription has to be at least $1, so the price never starts lower. Changing this never changes an existing subscription, because each one keeps its own copy of its price.
 */
export const MIN_GB = 50;
export const MAX_GB = 1500; // The pages that say "1.5 TB" have to be changed along with this.
export const CURRENCY = "USD";
export const BYTES_PER_GB = 1_000_000_000; // As everywhere else on the site.

/** Only a real whole number counts, so text from a request is refused too. */
export const isValidGb = (gb) => Number.isInteger(gb) && gb >= MIN_GB && gb <= MAX_GB;

const check = (gb) => {
  if (!isValidGb(gb)) throw new RangeError(`Storage must be a whole number of GB from ${MIN_GB} to ${MAX_GB}`);
};

/** The price of a month, in whole cents. */
export function monthlyPriceCents(gb) {
  check(gb);
  return Math.round(100 + 699 * ((gb - 50) / 950) ** 0.85);
}

export function storageBytes(gb) {
  check(gb);
  return gb * BYTES_PER_GB;
}

/** The slider's positions are whole numbers from 0 to this. It's enough for every GB to have its own, even near the top. */
export const SLIDER_STEPS = 100_000;
const RANGE = Math.log(MAX_GB / MIN_GB);

/** Logarithmic, so small sizes get as much of the slider as big ones. */
export function gbToSlider(gb) {
  check(gb);
  return Math.round(SLIDER_STEPS * Math.log(gb / MIN_GB) / RANGE);
}

export function sliderToGb(position) {
  const share = Math.min(1, Math.max(0, position / SLIDER_STEPS));
  return Math.round(MIN_GB * Math.exp(share * RANGE));
}

/** "50 GB", "1 TB", "1.5 TB". Never rounded, so it's always exactly what's being bought. */
export const formatGb = (gb) => (gb < 1000 ? `${gb} GB` : `${gb / 1000} TB`);
