import { expect, type APIResponse, type Page } from "@playwright/test";
import { LOCAL_USER, fillLocalPassword } from "./local-auth";

export const API_BASE = process.env.E2E_API_BASE ?? "http://localhost:3000";

export function authorization() {
	const { UI_USERNAME, UI_PASSWORD } = process.env;
	if (!UI_USERNAME || !UI_PASSWORD)
		throw new Error("Configure the E2E Basic fixture");
	return `Basic ${Buffer.from(`${UI_USERNAME}:${UI_PASSWORD}`).toString("base64")}`;
}

export async function apiJson<T>(
	response: APIResponse,
	status = 200,
): Promise<T> {
	expect(response.status(), "API response status").toBe(status);
	return (await response.json()) as T;
}

export async function loginAndSelectE2eProject(page: Page) {
	await page.goto("/login");
	await page.getByLabel(/Username/i).fill(LOCAL_USER);
	await fillLocalPassword(page);
	await page.getByRole("button", { name: /Sign in/i }).click();
	await page.waitForURL((url) => url.pathname === "/", { timeout: 5_000 });
	return selectProject(page, "E2E Project", "e2e-project");
}

export async function selectProject(page: Page, name: string, slug: string) {
	const selector = page.getByTestId("project-selector");
	await expect(selector).toBeEnabled();
	await expect(selector.locator("option", { hasText: name })).toHaveCount(1);
	await selector.selectOption({ label: name });
	const id = await selector.inputValue();
	expect(id).toMatch(
		/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
	);
	return { id, name, slug };
}
