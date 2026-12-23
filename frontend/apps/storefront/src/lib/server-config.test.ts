// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { parseServerConfig, ServerConfigError } from "./server-config";

const development = {
  API_BASE_URL: "http://localhost:5080",
  APP_ORIGIN: "http://localhost:3000",
  PORTAL: "all",
  CICEK_ENVIRONMENT: "development",
};

const production = {
  API_BASE_URL: "http://api:8080",
  APP_ORIGIN: "https://cicek.example",
  PORTAL: "customer",
};

function problemsOf(env: Record<string, string | undefined>): string {
  try {
    parseServerConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ServerConfigError);
    return (error as ServerConfigError).message;
  }
  throw new Error("expected the configuration to be rejected");
}

describe("portal identity", () => {
  it.each(["customer", "seller", "admin"] as const)("accepts %s in production", (portal) => {
    const config = parseServerConfig({ ...production, PORTAL: portal });
    expect(config.portal).toBe(portal);
    expect(config.environment).toBe("production");
  });

  it.each(["customer", "seller", "admin", "all"] as const)("accepts %s in development", (portal) => {
    expect(parseServerConfig({ ...development, PORTAL: portal }).portal).toBe(portal);
  });

  it.each([undefined, "", " ", "all ", " all", "Customer", "ALL", "root", "customer,seller", "storefront"])(
    "fails closed for PORTAL=%j in every environment",
    (portal) => {
      for (const environment of [undefined, "production", "development"]) {
        const env = { ...development, PORTAL: portal, CICEK_ENVIRONMENT: environment };
        expect(problemsOf(env)).toContain("PORTAL");
      }
    },
  );
});

describe("environment", () => {
  it("defaults to production when unset or empty", () => {
    expect(parseServerConfig({ ...production }).environment).toBe("production");
    expect(parseServerConfig({ ...production, CICEK_ENVIRONMENT: "" }).environment).toBe("production");
  });

  it.each(["prod", "Production", "PRODUCTION", "staging", "test", "dev", " development", "development "])(
    "rejects CICEK_ENVIRONMENT=%j",
    (value) => {
      expect(problemsOf({ ...production, CICEK_ENVIRONMENT: value })).toContain("CICEK_ENVIRONMENT");
    },
  );

  it.each([undefined, "", "production"])("rejects PORTAL=all when CICEK_ENVIRONMENT=%j", (value) => {
    expect(problemsOf({ ...development, CICEK_ENVIRONMENT: value })).toContain(
      "PORTAL=all is permitted only",
    );
  });

  it("accepts PORTAL=all only when development is explicit", () => {
    expect(parseServerConfig(development).portal).toBe("all");
  });

  it.each(["development", "production", "test", undefined])(
    "never lets NODE_ENV=%s change the outcome",
    (nodeEnv) => {
      const env = { ...development, NODE_ENV: nodeEnv };
      expect(parseServerConfig(env)).toMatchObject({
        portal: "all",
        environment: "development",
        cookieSecure: false,
      });
      expect(problemsOf({ ...env, CICEK_ENVIRONMENT: undefined })).toContain("PORTAL=all");
    },
  );
});

describe("origins and cookies", () => {
  it("accepts https production origins and secures cookies", () => {
    expect(parseServerConfig(production)).toMatchObject({
      appOrigin: "https://cicek.example",
      cookieSecure: true,
    });
  });

  it("keeps a port in the canonical origin", () => {
    expect(parseServerConfig({ ...production, APP_ORIGIN: "https://cicek.example:8443" }).appOrigin).toBe(
      "https://cicek.example:8443",
    );
  });

  it.each(["http://cicek.example", "http://localhost:3000"])(
    "rejects the http origin %s in production",
    (origin) => {
      expect(problemsOf({ ...production, APP_ORIGIN: origin })).toContain("APP_ORIGIN (must use https");
    },
  );

  it("requires APP_ORIGIN", () => {
    expect(problemsOf({ ...production, APP_ORIGIN: undefined })).toContain("APP_ORIGIN (required)");
  });

  it.each([
    "",
    "not a url",
    "//cicek.example",
    "ftp://cicek.example",
    "javascript:alert(1)",
    "https://user:secret@cicek.example",
    "https://cicek.example/path",
    "https://cicek.example/",
    "https://cicek.example?x=1",
    "https://cicek.example?",
    "https://cicek.example#fragment",
    "https://CICEK.example",
    "https://cicek.example:443",
  ])("rejects the malformed origin %j", (origin) => {
    for (const environment of ["production", "development"]) {
      const message = problemsOf({
        ...development,
        CICEK_ENVIRONMENT: environment,
        PORTAL: "customer",
        APP_ORIGIN: origin,
      });
      expect(message).toContain("APP_ORIGIN");
      // Values (credentials included) never reach the error message or the logs.
      expect(message).not.toContain("secret");
      expect(message).not.toContain("cicek.example/");
    }
  });

  it("rejects COOKIE_SECURE=false in production", () => {
    expect(problemsOf({ ...production, COOKIE_SECURE: "false" })).toContain("COOKIE_SECURE");
  });

  it("accepts COOKIE_SECURE=true in production", () => {
    expect(parseServerConfig({ ...production, COOKIE_SECURE: "true" }).cookieSecure).toBe(true);
  });

  it.each(["", "yes", "TRUE", "1"])("rejects COOKIE_SECURE=%j", (value) => {
    expect(problemsOf({ ...development, COOKIE_SECURE: value })).toContain("COOKIE_SECURE");
  });

  it.each([
    ["http://localhost:3000", undefined, false],
    ["https://dev.cicek.example", undefined, true],
    ["http://localhost:3000", "false", false],
    ["http://localhost:3000", "true", true],
    ["https://dev.cicek.example", "false", false],
  ])("derives cookieSecure in development for %s and COOKIE_SECURE=%s", (origin, secure, expected) => {
    const config = parseServerConfig({ ...development, APP_ORIGIN: origin, COOKIE_SECURE: secure });
    expect(config.cookieSecure).toBe(expected);
  });

  it("validates API_BASE_URL and normalises the trailing slash", () => {
    expect(problemsOf({ ...production, API_BASE_URL: "nope" })).toContain("API_BASE_URL");
    expect(parseServerConfig({ ...production, API_BASE_URL: "http://api:8080//" }).apiBaseUrl).toBe(
      "http://api:8080",
    );
  });

  it.each([
    [undefined, 0],
    ["0", 0],
    ["5", 5],
  ])("reads TRUSTED_PROXY_HOPS=%s", (value, expected) => {
    expect(parseServerConfig({ ...production, TRUSTED_PROXY_HOPS: value }).trustedProxyHops).toBe(expected);
  });

  it.each(["6", "-1", "1.5", "", "one"])("rejects TRUSTED_PROXY_HOPS=%j", (value) => {
    expect(problemsOf({ ...production, TRUSTED_PROXY_HOPS: value })).toContain("TRUSTED_PROXY_HOPS");
  });
});

describe("trusted portal origins", () => {
  const seller = {
    ...production,
    PORTAL: "seller",
    APP_ORIGIN: "https://seller.cicek.example",
    CUSTOMER_PORTAL_ORIGIN: "https://cicek.example",
    SELLER_PORTAL_ORIGIN: "https://seller.cicek.example",
    ADMIN_PORTAL_ORIGIN: "https://admin.cicek.example",
  };

  it("exposes the configured origins of all portals", () => {
    expect(parseServerConfig(seller).portalOrigins).toEqual({
      customer: "https://cicek.example",
      seller: "https://seller.cicek.example",
      admin: "https://admin.cicek.example",
    });
  });

  it("has no portal origins unless configured", () => {
    expect(parseServerConfig(production).portalOrigins).toEqual({});
  });

  it("rejects an own-portal origin that differs from APP_ORIGIN", () => {
    expect(problemsOf({ ...seller, SELLER_PORTAL_ORIGIN: "https://other.cicek.example" })).toContain(
      "SELLER_PORTAL_ORIGIN (must equal APP_ORIGIN",
    );
  });

  it("rejects two portals sharing an origin", () => {
    expect(problemsOf({ ...seller, ADMIN_PORTAL_ORIGIN: "https://cicek.example" })).toContain(
      "each portal needs its own origin",
    );
  });

  it("rejects portal origins combined with PORTAL=all", () => {
    expect(problemsOf({ ...development, CUSTOMER_PORTAL_ORIGIN: "http://localhost:3000" })).toContain(
      "PORTAL=all",
    );
  });

  it.each(["CUSTOMER_PORTAL_ORIGIN", "ADMIN_PORTAL_ORIGIN"])("holds %s to the same origin rules", (name) => {
    expect(problemsOf({ ...seller, [name]: "http://insecure.example" })).toContain(name);
    expect(problemsOf({ ...seller, [name]: "https://x.example/path" })).toContain(name);
    expect(problemsOf({ ...seller, [name]: "https://u:p@x.example" })).toContain(name);
  });
});

describe("the resulting configuration", () => {
  it("is immutable", () => {
    const config = parseServerConfig({ ...production, CUSTOMER_PORTAL_ORIGIN: "https://cicek.example" });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.portalOrigins)).toBe(true);
    expect(() => {
      (config as { portal: string }).portal = "all";
    }).toThrow(TypeError);
  });

  it("depends on the environment argument only, never on request input", () => {
    expect(parseServerConfig.length).toBe(1);
    const first = parseServerConfig(production);
    expect(parseServerConfig({ ...production })).toEqual(first);
  });

  it("is read once per process and does not follow later environment changes", async () => {
    vi.resetModules();
    for (const [name, value] of Object.entries(development)) vi.stubEnv(name, value);
    try {
      const { serverConfig } = await import("./server-config");
      const first = serverConfig();
      vi.stubEnv("PORTAL", "admin");
      vi.stubEnv("CICEK_ENVIRONMENT", "production");
      expect(serverConfig()).toBe(first);
      expect(serverConfig().portal).toBe("all");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
