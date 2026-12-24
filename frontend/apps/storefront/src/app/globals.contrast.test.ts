// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Contrast of the semantic colour pairs of the CURRENT, temporary presentation (the tokens in globals.css). This is not a
 * conformance claim for the final brand: the check must be repeated when the approved palette replaces these values.
 *
 * Known gaps NOT covered here (recorded for the designer hand-off, present before M4.1): the control borders (border-strong,
 * about 1.3:1) and placeholder text (ink-400) are below the 3:1 / 4.5:1 thresholds of the current temporary presentation.
 */

const css = readFileSync(resolve(__dirname, "globals.css"), "utf8");

function tokenTable(): Map<string, string> {
  const table = new Map<string, string>();
  for (const match of css.matchAll(/--color-([a-z0-9-]+)\s*:\s*([^;]+);/g))
    table.set(match[1]!, match[2]!.trim());
  return table;
}
const tokens = tokenTable();

type Rgb = [number, number, number];

/** OKLCH -> linear sRGB (Ottosson's reference matrices), clamped to the gamut. */
function oklchToLinear(L: number, C: number, hDeg: number): Rgb {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return [
    clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

function resolveColor(name: string, depth = 0): Rgb {
  const value = tokens.get(name);
  if (value === undefined || depth > 5) throw new Error(`unknown colour token ${name}`);
  const alias = /^var\(--color-([a-z0-9-]+)\)$/.exec(value);
  if (alias) return resolveColor(alias[1]!, depth + 1);
  const oklch = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(value);
  if (!oklch) throw new Error(`unsupported colour ${name}: ${value}`);
  return oklchToLinear(Number(oklch[1]), Number(oklch[2]), Number(oklch[3]));
}

const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

export function contrast(foreground: string, background: string): number {
  const [hi, lo] = [luminance(resolveColor(foreground)), luminance(resolveColor(background))].sort(
    (x, y) => y - x,
  );
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("contrast calculation", () => {
  it("reproduces known reference values (the converter is not vacuous)", () => {
    expect(luminance(oklchToLinear(1, 0, 0))).toBeCloseTo(1, 2); // white
    expect(luminance(oklchToLinear(0, 0, 0))).toBeCloseTo(0, 3); // black
    // oklch(0.45 0 0) is a mid-grey (about sRGB #5e5e5e); against white it is close to 6.6:1
    expect(contrast("surface", "ink-600")).toBeGreaterThan(6);
    expect(contrast("surface", "ink-600")).toBeLessThan(7.5);
    expect(contrast("surface", "surface")).toBeCloseTo(1, 5);
  });

  it("finds the tokens this test relies on", () => {
    expect(tokens.size).toBeGreaterThan(30);
    for (const name of ["surface", "on-brand", "focus", "info-50", "warning-500"])
      expect(tokens.has(name)).toBe(true);
  });

  it("keeps the information tokens aligned with the brand tint they currently alias", () => {
    expect(tokens.get("info-50")).toBe("var(--color-brand-50)");
    expect(tokens.get("info-200")).toBe("var(--color-brand-200)");
    expect(tokens.get("info-900")).toBe("var(--color-brand-900)");
  });
});

const textPairs: [string, string, string][] = [
  ["body text", "ink-900", "ink-50"],
  ["text on cards", "ink-900", "surface"],
  ["secondary text on cards", "ink-600", "surface"],
  ["secondary text on the page", "ink-600", "ink-50"],
  ["links on cards", "brand-700", "surface"],
  ["links on the page", "brand-700", "ink-50"],
  ["primary button", "on-brand", "brand-600"],
  ["primary button hover", "on-brand", "brand-700"],
  ["current navigation item", "brand-900", "brand-50"],
  ["information alert", "info-900", "info-50"],
  ["success alert", "success-800", "success-50"],
  ["warning alert and badge", "warning-800", "warning-50"],
  ["error alert", "danger-800", "danger-50"],
  ["field error text", "danger-700", "surface"],
  ["neutral badge", "ink-900", "ink-100"],
];

const uiPairs: [string, string, string][] = [
  ["focus indicator on cards", "focus", "surface"],
  ["focus indicator on the page", "focus", "ink-50"],
];

describe("contrast of the current presentation", () => {
  it.each(textPairs)("%s meets 4.5:1 (%s on %s)", (_name, foreground, background) => {
    expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(uiPairs)("%s meets 3:1 (%s against %s)", (_name, foreground, background) => {
    expect(contrast(foreground, background)).toBeGreaterThanOrEqual(3);
  });
});
