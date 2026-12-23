/**
 * Runs once when the server process starts (`next start`, the standalone server and `next dev`), never during
 * `next build`. An invalid configuration makes the process exit before it accepts a request, so a misconfigured
 * portal cannot serve traffic. The edge runtime (proxy) holds no server configuration and is skipped.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { serverConfig } = await import("./lib/server-config");
  const config = serverConfig(); // throws ServerConfigError (variable names and rules only, no values)

  // Only non-sensitive identity is logged, so an operator can tell which mode a container started in.
  console.info(`[config] portal=${config.portal} environment=${config.environment}`);
  if (config.environment === "development") {
    console.warn(
      "[config] CICEK_ENVIRONMENT=development: development-only relaxations are active. Never use it in production.",
    );
  }
}
