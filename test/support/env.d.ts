import type { Env as WorkerEnv } from "../../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      readonly AUTH_TOKEN: string;
    }
    interface GlobalProps {
      mainModule: typeof import("../../src/index");
    }
  }
}
