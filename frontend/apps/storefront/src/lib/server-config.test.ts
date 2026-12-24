// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { parseServerConfig, ServerConfigError } from "./server-config";

const development = {
  API_BASE_URL: "http://localhost:5080",
  APP_ORIGIN: "http://localhost:3000",
  PORTAL: "customer",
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

  it.each(["customer", "seller", "admin"] as const)("accepts %s in development", (portal) => {
    expect(parseServerConfig({ ...development, PORTAL: portal }).portal).toBe(portal);
  });

  it.each([
    undefined,
    "",
    " ",
    "all", // the removed combined mode: unknown everywhere, development included
    "all ",
    " all",
    "Customer",
    "ALL",
    "root",
    "customer,seller",
    "storefront",
  ])("fails closed for PORTAL=%j in every environment, naming the variable and never the value", (portal) => {
    for (const environment of [undefined, "production", "development"]) {
      const env = {
        ...development,
        APP_ORIGIN: environment === "development" ? "http://localhost:3000" : "https://cicek.example",
        PORTAL: portal,
        CICEK_ENVIRONMENT: environment,
      };
      const message = problemsOf(env);
      expect(message).toContain("PORTAL (required");
      if (portal) expect(message).not.toContain(`"${portal}"`);
    }
  });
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

  it.each([undefined, "", "production", "development"])(
    "rejects PORTAL=all when CICEK_ENVIRONMENT=%j (there is no combined mode, even for local development)",
    (value) => {
      const message = problemsOf({ ...development, PORTAL: "all", CICEK_ENVIRONMENT: value });
      expect(message).toContain("PORTAL (required; one of customer, seller, admin)");
    },
  );

  it("accepts a development configuration only for one concrete portal", () => {
    expect(parseServerConfig(development).portal).toBe("customer");
  });

  it.each(["development", "production", "test", undefined])(
    "never lets NODE_ENV=%s change the outcome",
    (nodeEnv) => {
      // The real process environment is changed too, so an implementation that consulted NODE_ENV would be caught.
      vi.stubEnv("NODE_ENV", nodeEnv);
      try {
        expect(parseServerConfig(development)).toMatchObject({
          portal: "customer",
          environment: "development",
          cookieSecure: false,
        });
        expect(problemsOf({ ...development, CICEK_ENVIRONMENT: undefined })).toContain(
          "APP_ORIGIN (must use https",
        );
        expect(parseServerConfig({ ...production, COOKIE_SECURE: undefined }).cookieSecure).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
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
      if (origin) expect(message).not.toContain(origin);
    }
  });

  it("never echoes a rejected production http origin", () => {
    const message = problemsOf({ ...production, APP_ORIGIN: "http://internal-host.example:8080" });
    expect(message).toContain("APP_ORIGIN (must use https");
    expect(message).not.toContain("internal-host");
  });

  describe("development accepts insecure browser-facing origins only on loopback hosts", () => {
    it.each([
      "http://localhost:3000",
      "http://localhost",
      "http://seller.localhost:3001",
      "http://admin.localhost:3002",
      "http://127.0.0.1:3000",
      "http://127.0.0.2:3000",
      "http://127.255.255.254:3000",
      "http://[::1]:3000",
    ])("accepts %s", (origin) => {
      expect(parseServerConfig({ ...development, APP_ORIGIN: origin }).appOrigin).toBe(origin);
      expect(
        parseServerConfig({ ...development, APP_ORIGIN: origin, COOKIE_SECURE: "false" }).cookieSecure,
      ).toBe(false);
    });

    it.each([
      "http://192.168.1.10:3000",
      "http://10.0.0.5:3000",
      "http://203.0.113.7:3000",
      "http://example.com",
      "http://cicek.example:3000",
      "http://localhost.example.com:3000",
      "http://127.0.0.1.example.com:3000",
      "http://evil.localhost:3000", // only the project's own local names are trusted, not any *.localhost
      "http://a.b.localhost:3000",
      "http://customer.localhost:3000",
      "http://notlocalhost:3000",
      "http://evillocalhost:3000",
      "http://localhost.:3000",
      "http://0.0.0.0:3000",
      "http://[::]:3000",
      "http://128.0.0.1:3000",
    ])("rejects the non-loopback http origin %s", (origin) => {
      const message = problemsOf({ ...development, APP_ORIGIN: origin });
      expect(message).toContain("APP_ORIGIN (must use https unless it is a loopback host");
      expect(message).not.toContain(origin);
    });

    it.each([
      "http://[::ffff:127.0.0.1]:3000", // serialised as [::ffff:7f00:1]
      "http://LOCALHOST:3000",
      "http://Seller.Localhost:3001",
      "http://localhost:3000/",
      "http://user@localhost:3000",
      "http://127.1:3000", // normalised to 127.0.0.1
      "http://2130706433:3000", // decimal form of 127.0.0.1
      "http://0x7f.0.0.1:3000",
      "http://127.0.0.256:3000",
    ])("rejects the non-canonical loopback spelling %s", (origin) => {
      expect(problemsOf({ ...development, APP_ORIGIN: origin })).toContain("APP_ORIGIN (must");
    });

    it.each(["http://192.168.1.10:3000", "http://cicek.example", "http://localhost.example.com"])(
      "rejects a non-loopback http portal origin %s",
      (origin) => {
        const config = { ...development, PORTAL: "seller", APP_ORIGIN: "http://localhost:3000" };
        expect(problemsOf({ ...config, CUSTOMER_PORTAL_ORIGIN: origin })).toContain(
          "CUSTOMER_PORTAL_ORIGIN (must use https",
        );
      },
    );

    it("accepts a non-loopback https origin in development", () => {
      expect(
        parseServerConfig({ ...development, PORTAL: "customer", APP_ORIGIN: "https://dev.cicek.example" })
          .cookieSecure,
      ).toBe(true);
    });

    it.each(["https://dev.cicek.example", "https://203.0.113.7"])(
      "rejects COOKIE_SECURE=false with the non-loopback origin %s",
      (origin) => {
        expect(problemsOf({ ...development, APP_ORIGIN: origin, COOKIE_SECURE: "false" })).toContain(
          "COOKIE_SECURE (false is permitted only for a loopback APP_ORIGIN)",
        );
      },
    );

    it("does not restrict the private server-to-server API_BASE_URL", () => {
      for (const api of [
        "http://api:8080",
        "http://host.docker.internal:5080",
        "http://10.1.2.3:8080",
        "https://api.cicek.example",
      ]) {
        expect(parseServerConfig({ ...development, API_BASE_URL: api }).apiBaseUrl).toBe(api);
        expect(parseServerConfig({ ...production, API_BASE_URL: api }).apiBaseUrl).toBe(api);
      }
    });
  });

  it("rejects COOKIE_SECURE=false in production", () => {
    expect(problemsOf({ ...production, COOKIE_SECURE: "false" })).toContain(
      "COOKIE_SECURE (false is permitted only when CICEK_ENVIRONMENT=development)",
    );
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
    ["https://localhost:3000", "false", false],
  ])("derives cookieSecure in development for %s and COOKIE_SECURE=%s", (origin, secure, expected) => {
    const config = parseServerConfig({
      ...development,
      APP_ORIGIN: origin,
      COOKIE_SECURE: secure,
    });
    expect(config.cookieSecure).toBe(expected);
  });

  describe("the removed combined portal", () => {
    it.each([
      "http://localhost:3000",
      "https://localhost:3000",
      "http://127.0.0.1:3000",
      "https://cicek.example",
      "https://203.0.113.7",
    ])("is rejected with APP_ORIGIN %s, loopback or not, without echoing the origin", (origin) => {
      const message = problemsOf({ ...development, PORTAL: "all", APP_ORIGIN: origin });
      expect(message).toContain("PORTAL (required");
      expect(message).not.toContain(origin);
    });

    it("leaves the single-portal modes unrestricted by any loopback rule beyond the origin rules", () => {
      for (const portal of ["customer", "seller", "admin"]) {
        expect(
          parseServerConfig({ ...development, PORTAL: portal, APP_ORIGIN: "https://dev.cicek.example" })
            .portal,
        ).toBe(portal);
      }
    });
  });

  it.each([undefined, "", "nope", "ftp://api:21", "file:///etc/passwd", "javascript:alert(1)"])(
    "rejects API_BASE_URL=%j",
    (value) => {
      expect(problemsOf({ ...production, API_BASE_URL: value })).toContain(
        "API_BASE_URL (required; must be a valid http or https URL)",
      );
    },
  );

  it("validates API_BASE_URL and normalises the trailing slash", () => {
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

  it.each(["6", "-1", "1.5", "", "one", " 1"])("rejects TRUSTED_PROXY_HOPS=%j", (value) => {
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

  it("treats empty portal origins (a Compose ${VAR:-} substitution) as not configured", () => {
    expect(
      parseServerConfig({
        ...production,
        CUSTOMER_PORTAL_ORIGIN: "",
        SELLER_PORTAL_ORIGIN: "",
        ADMIN_PORTAL_ORIGIN: "",
      }).portalOrigins,
    ).toEqual({});
  });

  it("allows http portal origins for a single portal in development", () => {
    const config = parseServerConfig({
      ...development,
      PORTAL: "seller",
      APP_ORIGIN: "http://seller.localhost:3001",
      SELLER_PORTAL_ORIGIN: "http://seller.localhost:3001",
      CUSTOMER_PORTAL_ORIGIN: "http://localhost:3000",
    });
    expect(config.portalOrigins).toEqual({
      seller: "http://seller.localhost:3001",
      customer: "http://localhost:3000",
    });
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

  it("rejects PORTAL=all even with portal origins configured", () => {
    expect(
      problemsOf({ ...development, PORTAL: "all", CUSTOMER_PORTAL_ORIGIN: "http://localhost:3000" }),
    ).toContain("PORTAL (required");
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
      (config as { portal: string }).portal = "admin";
    }).toThrow(TypeError);
  });

  it("depends on the environment argument only, not on the process environment", () => {
    vi.stubEnv("PORTAL", "admin");
    vi.stubEnv("CICEK_ENVIRONMENT", "development");
    vi.stubEnv("APP_ORIGIN", "http://other.invalid");
    try {
      expect(parseServerConfig(production)).toMatchObject({
        portal: "customer",
        environment: "production",
        appOrigin: "https://cicek.example",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports every problem at once, by name", () => {
    let error: unknown;
    try {
      parseServerConfig({ API_BASE_URL: "nope", APP_ORIGIN: "http://x.example", COOKIE_SECURE: "false" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ServerConfigError);
    expect((error as ServerConfigError).problems).toHaveLength(4);
    expect((error as ServerConfigError).problems.map((p) => p.split(" ")[0])).toEqual([
      "PORTAL",
      "API_BASE_URL",
      "APP_ORIGIN",
      "COOKIE_SECURE",
    ]);
  });

  it("does not cache a failed first use and recovers once the environment is valid", async () => {
    vi.resetModules();
    for (const name of Object.keys(development)) vi.stubEnv(name, undefined);
    try {
      const { serverConfig } = await import("./server-config");
      expect(() => serverConfig()).toThrow("Invalid storefront server configuration");
      for (const [name, value] of Object.entries(development)) vi.stubEnv(name, value);
      expect(serverConfig().portal).toBe("customer");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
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
      expect(serverConfig().portal).toBe("customer");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
