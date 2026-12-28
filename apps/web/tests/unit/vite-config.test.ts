import { afterEach, describe, expect, it, vi } from "vitest";
import viteConfig from "../../vite.config";

describe("Vite development bind address", () => {
	afterEach(() => vi.unstubAllEnvs());

	it.each([
		[undefined, "127.0.0.1"],
		["", "127.0.0.1"],
		["0.0.0.0", "0.0.0.0"],
	])("resolves WEB_BIND_ADDRESS=%s to %s", async (address, expected) => {
		vi.stubEnv("WEB_BIND_ADDRESS", address);
		vi.resetModules();
		const { default: config } = await import("../../vite.config");
		expect(config.server?.host).toBe(expected);
	});
});

describe("Vite security headers", () => {
	it("allows the React dev preamble without weakening preview CSP", () => {
		const serverHeaders = viteConfig.server?.headers as Record<string, string>;
		const previewHeaders = viteConfig.preview?.headers as Record<
			string,
			string
		>;

		expect(serverHeaders["Content-Security-Policy"]).toContain(
			"script-src 'self' 'unsafe-inline'",
		);
		expect(previewHeaders["Content-Security-Policy"]).not.toContain(
			"script-src 'self' 'unsafe-inline'",
		);
	});
});
