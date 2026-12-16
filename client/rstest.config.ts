import { defineConfig } from "@rstest/core";

export default defineConfig({
    include: ["tests/**/*.test.ts"],
    testEnvironment: "node",
    plugins: [
        {
            name: "test-server-port",
            setup(api) {
                // Module mocking starts a server; leave port 3000 for the running platform.
                api.modifyRsbuildConfig((config) => {
                    config.server = { ...config.server, host: "127.0.0.1", port: 0 };
                });
            },
        },
    ],
});
