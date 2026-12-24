// Readiness gate for every Playwright run. "Container healthy" only proves each service answers inside its own container; the
// tests need the whole path to work through the PUBLISHED port: browser -> storefront -> BFF -> API -> PostgreSQL. Probing it up
// front turns "the first tests failed because the stack was still settling" into one clear, bounded failure (or a pass).
// It waits for consecutive successes rather than a single one, because a freshly started stack can answer once and then stall.
import { EXTERNAL_STACK, PORTAL_URLS, type PortalName } from "./portals";

// Full-stack runs probe EVERY portal process (each has its own origin and its own health); the storefront-only smoke run
// starts one customer process and probes only that. The API leg is required for full-stack runs only.
const FULL_STACK = Boolean(process.env.E2E_FULL_STACK);
const PORTALS: PortalName[] = EXTERNAL_STACK ? ["customer", "seller", "admin"] : ["customer"];
const PROBES = [
  ...PORTALS.map((portal) => ({
    base: PORTAL_URLS[portal],
    path: "/login",
    expect: `${portal} storefront renders`,
  })),
  ...(FULL_STACK
    ? [
        {
          base: PORTAL_URLS.customer,
          path: "/api/bff/v1/categories",
          expect: "storefront -> API -> PostgreSQL answers",
        },
      ]
    : []),
];
const REQUIRED_CONSECUTIVE = 5;
const DEADLINE_MS = 180_000;

async function probe(base: string, path: string): Promise<boolean> {
  try {
    const response = await fetch(new URL(path, base), { signal: AbortSignal.timeout(5_000) });
    await response.arrayBuffer();
    return response.ok;
  } catch {
    return false;
  }
}

export default async function globalSetup(): Promise<void> {
  const started = Date.now();
  let consecutive = 0;
  let failures = 0;
  while (consecutive < REQUIRED_CONSECUTIVE) {
    if (Date.now() - started > DEADLINE_MS) {
      throw new Error(
        `The stack was not ready after ${DEADLINE_MS / 1000}s ` +
          `(${consecutive}/${REQUIRED_CONSECUTIVE} consecutive probes, ${failures} failed probes). ` +
          `Probed: ${PROBES.map((p) => `${p.base}${p.path} (${p.expect})`).join(", ")}.`,
      );
    }
    const results = await Promise.all(PROBES.map((p) => probe(p.base, p.path)));
    if (results.every(Boolean)) {
      consecutive += 1;
    } else {
      consecutive = 0;
      failures += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(`Stack ready after ${((Date.now() - started) / 1000).toFixed(1)}s (${failures} failed probes)`);
}
