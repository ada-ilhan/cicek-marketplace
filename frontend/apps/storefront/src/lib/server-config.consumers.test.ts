// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const validEnvironment = {
  API_BASE_URL: "http://api.invalid",
  APP_ORIGIN: "http://localhost:3000",
  PORTAL: "customer",
  CICEK_ENVIRONMENT: "development",
  COOKIE_SECURE: "false",
  NEXT_RUNTIME: "nodejs",
};

function useEnvironment(overrides: Record<string, string | undefined> = {}) {
  for (const [name, value] of Object.entries({ ...validEnvironment, ...overrides })) {
    vi.stubEnv(name, value);
  }
}

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("startup validation (instrumentation)", () => {
  it("accepts a valid configuration", async () => {
    useEnvironment();
    const { register } = await import("@/instrumentation");
    await expect(register()).resolves.toBeUndefined();
  });

  it.each([
    ["PORTAL is missing", { PORTAL: undefined }, "PORTAL (required"],
    ["PORTAL is unknown", { PORTAL: "storefront" }, "PORTAL (required"],
    [
      "PORTAL=all is requested in production",
      { PORTAL: "all", CICEK_ENVIRONMENT: undefined },
      "PORTAL (required",
    ],
    ["PORTAL=all is requested in development", { PORTAL: "all" }, "PORTAL (required"],
    [
      "production uses an http origin",
      { PORTAL: "customer", CICEK_ENVIRONMENT: "production", COOKIE_SECURE: undefined },
      "APP_ORIGIN (must use https",
    ],
    [
      "production disables secure cookies",
      { PORTAL: "customer", APP_ORIGIN: "https://cicek.example", CICEK_ENVIRONMENT: "production" },
      "COOKIE_SECURE (false is permitted only",
    ],
    [
      "APP_ORIGIN carries credentials",
      { APP_ORIGIN: "https://user:secret@cicek.example" },
      "must not contain credentials",
    ],
    ["API_BASE_URL is not http(s)", { API_BASE_URL: "ftp://api.invalid" }, "API_BASE_URL (required"],
  ])("rejects at startup when %s", async (_name, overrides, rule) => {
    useEnvironment(overrides);
    const { register } = await import("@/instrumentation");
    const failure = await register().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("Invalid storefront server configuration");
    expect((failure as Error).message).toContain(rule);
    expect((failure as Error).message).not.toContain("secret");
  });

  it("does not run in the edge runtime, which holds no server configuration", async () => {
    useEnvironment({ NEXT_RUNTIME: "edge", PORTAL: undefined });
    const { register } = await import("@/instrumentation");
    await expect(register()).resolves.toBeUndefined();
  });

  it("warns when the development relaxations are active and never logs addresses or secrets", async () => {
    useEnvironment();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { register } = await import("@/instrumentation");
    await register();
    expect(info).toHaveBeenCalledWith("[config] portal=customer environment=development");
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = [...info.mock.calls, ...warn.mock.calls].flat().join(" ");
    expect(logged).not.toContain("localhost");
  });

  it("starts a production portal quietly, logging only its identity", async () => {
    useEnvironment({
      PORTAL: "seller",
      APP_ORIGIN: "https://seller.cicek.example",
      CICEK_ENVIRONMENT: "production",
      COOKIE_SECURE: undefined,
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { register } = await import("@/instrumentation");
    await register();
    expect(info).toHaveBeenCalledWith("[config] portal=seller environment=production");
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("consumers do not take the portal or origin from the request", () => {
  async function post(headers: Record<string, string>) {
    const { handleCredentialsRequest } = await import("@/lib/auth-handlers");
    const request = new NextRequest("http://localhost:3000/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: "{}",
    });
    return handleCredentialsRequest(request, z.object({ email: z.string() }), async () => {
      throw new Error("the upstream must not be called");
    });
  }

  it("keeps the CSRF decision on the configured origin when Host and forwarded headers claim another", async () => {
    useEnvironment();
    const spoofed = {
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
      "x-portal": "admin",
      host: "evil.example",
    };

    const crossSite = await post({ ...spoofed, origin: "https://evil.example" });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ code: "csrf.rejected" });

    // The configured origin passes the CSRF gate (then fails validation, 400) whatever the claimed headers say.
    const sameSite = await post({ ...spoofed, origin: "http://localhost:3000" });
    expect(sameSite.status).toBe(400);
  });

  it("applies the same CSRF decision to a production seller portal", async () => {
    useEnvironment({
      PORTAL: "seller",
      APP_ORIGIN: "https://seller.cicek.example",
      CICEK_ENVIRONMENT: "production",
      COOKIE_SECURE: undefined,
    });
    const spoofed = { "x-forwarded-host": "seller.cicek.example", "x-portal": "admin", host: "evil.example" };

    const crossSite = await post({ ...spoofed, origin: "https://evil.example" });
    expect(crossSite.status).toBe(403);
    // A sibling portal's origin is not this portal's origin either.
    const sibling = await post({ ...spoofed, origin: "https://admin.cicek.example" });
    expect(sibling.status).toBe(403);
    const sameSite = await post({ ...spoofed, origin: "https://seller.cicek.example" });
    expect(sameSite.status).toBe(400);
  });

  it("takes the portal, environment and cookie policy from the process environment", async () => {
    useEnvironment({
      PORTAL: "seller",
      APP_ORIGIN: "https://seller.cicek.example",
      CICEK_ENVIRONMENT: "production",
    });
    vi.stubEnv("COOKIE_SECURE", undefined);
    const { serverConfig } = await import("@/lib/server-config");
    expect(serverConfig()).toMatchObject({ portal: "seller", environment: "production", cookieSecure: true });
  });
});

describe("server-only boundaries", () => {
  const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
    });
  }

  it("keeps the configuration module server-only", () => {
    const source = readFileSync(path.join(sourceRoot, "lib", "server-config.ts"), "utf8");
    expect(source.split("\n")[0]).toBe('import "server-only";');
  });

  it("is never imported by client components", () => {
    const offenders = sourceFiles(sourceRoot).filter((file) => {
      const text = readFileSync(file, "utf8");
      return /^["']use client["']/m.test(text) && /server-config/.test(text);
    });
    expect(offenders).toEqual([]);
  });

  it("exposes no portal, origin or cookie setting through NEXT_PUBLIC variables or the Next.js env block", () => {
    const publicNames = sourceFiles(sourceRoot).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/NEXT_PUBLIC_[A-Z0-9_]+/g)].map((match) => match[0]),
    );
    expect(publicNames.filter((name) => /PORTAL|ORIGIN|COOKIE|ENVIRONMENT|API/.test(name))).toEqual([]);

    const nextConfig = readFileSync(path.resolve(sourceRoot, "..", "next.config.ts"), "utf8");
    expect(nextConfig).not.toMatch(/\benv\s*:/);
  });
});
