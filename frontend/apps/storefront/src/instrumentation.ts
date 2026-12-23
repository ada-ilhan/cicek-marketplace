/**
 * Validates the server configuration through Next's instrumentation hook. It never runs during `next build`.
 * Verified for Next 16.4.6: `next dev` runs it at startup, but a production server (`next start`, standalone) runs it
 * when it prepares to handle its first request, and Next remembers a failure. An invalid configuration therefore
 * makes every request fail before any page, route or API call runs, so the process can never become ready; it does not
 * exit by itself (a container entrypoint would be needed for that: milestone M5). The edge runtime (proxy) holds no
 * server configuration and is skipped.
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
