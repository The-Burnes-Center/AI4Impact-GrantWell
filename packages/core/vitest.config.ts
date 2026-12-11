import { defineConfig } from "vitest/config";
import lambdaConfig from "./vitest.lambda.config";

export default defineConfig({
  resolve: lambdaConfig.resolve,
  test: {
    include: ["test/**/*.test.ts"],
    // Handler tests run without the synth, via vitest.lambda.config.ts (npm run test:lambda).
    exclude: ["test/lambda/**", "**/node_modules/**"],
    globalSetup: ["test/global-setup.ts"],
    server: lambdaConfig.test?.server,
  },
});
