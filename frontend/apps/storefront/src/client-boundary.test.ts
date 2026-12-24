// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A component that uses React state/effect hooks must be a client component. Unit tests (jsdom) ignore the "use client"
 * directive, so a missing one only fails in `next build` when a server component imports the module. This source check
 * catches that class of defect without a build (`useId` is allowed in server components, so it is not listed). Files that only run below a client parent may be listed in ALLOWED.
 */
const HOOK =
  /\buse(State|Effect|LayoutEffect|Ref|Reducer|Memo|Callback|Context|Transition|SyncExternalStore)\(/;
const ALLOWED = new Set<string>([]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(entry) && !/\.test\.tsx$/.test(entry) ? [path] : [];
  });
}

const roots = [resolve(__dirname), resolve(__dirname, "../../../packages/ui/src")];
const files = roots.flatMap(sources);

describe("client component boundary", () => {
  it("finds the component sources", () => {
    expect(files.length).toBeGreaterThan(40);
  });

  it("marks every component that uses React hooks with the 'use client' directive", () => {
    const missing = files
      .filter((file) => HOOK.test(readFileSync(file, "utf8")))
      .filter(
        (file) =>
          !/^\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(readFileSync(file, "utf8")),
      )
      .map((file) => relative(resolve(__dirname, "../../../.."), file).replaceAll("\\", "/"))
      .filter((file) => !ALLOWED.has(file));
    expect(missing).toEqual([]);
  });
});
