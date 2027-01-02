import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// @ts-ignore: plain JavaScript, because the browser loads the same file.
import { formatGb, gbToSlider, isValidGb, MAX_GB, MIN_GB, monthlyPriceCents, SLIDER_STEPS, sliderToGb, storageBytes } from "../public/pricing.js";

test("prices match the chart that was agreed", () => {
  const chart = [[50, 100], [100, 157], [150, 203], [200, 246], [300, 325], [400, 399], [500, 470], [600, 539], [750, 639], [1000, 799]];
  for (const [gb, cents] of chart) assert.equal(monthlyPriceCents(gb), cents, `${gb} GB`);
});

test("the same curve carries on to 1.5 TB, and stops there", () => {
  for (const [gb, cents] of [[1250, 953], [1500, 1101]]) assert.equal(monthlyPriceCents(gb), cents, `${gb} GB`);
  assert.equal(MAX_GB, 1500);
});

test("all 1,451 sizes have a whole-cent price that never goes down, or under Square's $1 minimum", () => {
  let before = 100;
  for (let gb = MIN_GB; gb <= MAX_GB; gb++) {
    const cents = monthlyPriceCents(gb);
    assert.ok(Number.isSafeInteger(cents) && cents >= before, `${gb} GB: ${cents} after ${before}`);
    // Far enough from half a cent that a browser and the server can't round differently.
    const exact = 100 + 699 * ((gb - 50) / 950) ** 0.85;
    assert.ok(Math.abs(exact % 1 - 0.5) > 1e-6, `${gb} GB is too close to half a cent`);
    before = cents;
  }
});

test("anything but a whole number of GB from 50 to 1,500 is refused", () => {
  for (const bad of [49, 1501, 10_000, 0, -50, 50.5, 99.999, NaN, Infinity, "50", "", null, undefined, [50], { gb: 50 }, true]) {
    assert.equal(isValidGb(bad), false, String(bad));
    for (const use of [monthlyPriceCents, storageBytes, gbToSlider]) assert.throws(() => use(bad), RangeError);
  }
});

test("storage is exact in bytes", () => {
  assert.equal(storageBytes(50), 50_000_000_000);
  assert.equal(storageBytes(1500), 1_500_000_000_000);
});

test("every GB has its own slider position, which leads back to it", () => {
  assert.equal(gbToSlider(MIN_GB), 0);
  assert.equal(gbToSlider(MAX_GB), SLIDER_STEPS);
  for (let gb = MIN_GB; gb <= MAX_GB; gb++) assert.equal(sliderToGb(gbToSlider(gb)), gb);
  assert.equal(sliderToGb(SLIDER_STEPS / 2), 274); // Halfway is the geometric middle, not 775.
});

test("sizes read naturally", () => {
  assert.deepEqual([50, 999, 1000, 1500, 1234, 10_000].map(formatGb), ["50 GB", "999 GB", "1 TB", "1.5 TB", "1.234 TB", "10 TB"]);
});

test("every price written on a page is the one that's charged", () => {
  const read = (name: string) => readFileSync(join(process.env.PROJECT!, "public", `${name}.html`), "utf8");
  const price = (gb: number) => (monthlyPriceCents(gb) / 100).toFixed(2);
  const home = read("index");
  for (const [gb, name] of [[100, "100 GB"], [500, "500 GB"], [1000, "1 TB"]] as const) {
    assert.ok(home.includes(`<dt>${name}</dt><dd>$${price(gb)} a month</dd>`), name);
  }
  const allowed = [50, 100, 500, 1000].map(price);
  for (const page of ["index", "billing", "support"]) {
    for (const [, found] of read(page).matchAll(/\$(\d+(?:\.\d+)?)/g)) assert.ok(allowed.includes(Number(found).toFixed(2)), `${page}.html says $${found}`);
  }
  // What search engines are told. The free account is 0.
  const told = [...home.matchAll(/"price": "([\d.]+)"/g)].map(([, found]) => found);
  assert.deepEqual(told, ["0", price(50), price(50)]);
});
