import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const EXCLUDED = ["cloudflare-hrana/**", "node_modules/**"];

export default defineConfig({
  test: {
    projects: [
      {
        // Runs inside workerd with a real local D1 database.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              // Takes precedence over a developer's `.dev.vars`.
              bindings: {
                AUTH_TOKEN: "test-token-that-is-at-least-32-bytes-long",
                HTTP_IP_RATE_LIMIT_ENABLED: "true",
              },
              ratelimits: {
                // Overrides the limit of `wrangler.jsonc`, which all tests in a file would share because
                // they run from the same address. Tests of the limit use `createRateLimiter()`.
                HTTP_IP_RATE_LIMITER: {
                  namespace_id: "1001",
                  simple: { limit: 1_000_000, period: 60 },
                },
              },
            },
          }),
        ],
        test: {
          name: "worker",
          include: ["test/{unit,e2e}/**/*.test.ts"],
          exclude: EXCLUDED,
          setupFiles: ["./test/support/reset-d1.ts"],
        },
      },
      {
        // Reads the documentation from disk, which workerd cannot do.
        test: {
          name: "documentation",
          environment: "node",
          include: ["test/documentation.test.ts"],
          exclude: EXCLUDED,
        },
      },
    ],
  },
});
