import { expect, test } from "@playwright/test";
import {
	seedExternalResults,
	externalPath,
} from "../fixtures/external-results";
import { loginAndSelectE2eProject, selectProject } from "./project-fixture";

test("sealed detail leads to explicit comparison, never the newest arm", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const other = await selectProject(
		page,
		"E2E Other Project",
		"e2e-other-project",
	);
	await selectProject(page, project.name, project.slug);
	const { partial, oldest } = await seedExternalResults(
		request,
		project.id,
		other.id,
	);
	const main = page.getByRole("main");
	const compare = main.getByRole("link", { name: "Compare", exact: true });
	const requests: string[] = [];
	page.on("request", (req) => {
		const path = new URL(req.url()).pathname;
		if (path.startsWith(externalPath)) requests.push(path);
	});
	await page.goto(`/evaluations/external/${oldest}`);
	await expect(main.getByRole("heading", { name: "Coverage" })).toBeVisible();
	await expect(compare).toHaveCount(0);
	await page.goto(`/evaluations/external/${partial}`);
	await expect(main.getByRole("heading", { name: "Coverage" })).toBeVisible();
	await expect(compare).toBeVisible();
	requests.length = 0;
	await compare.press("Enter");
	await expect(
		main.getByRole("heading", { name: "Compare external runs" }),
	).toBeVisible();
	await expect(main.getByLabel("Baseline arm")).toHaveValue("");
	await expect(
		main.getByRole("button", { name: "Compare", exact: true }),
	).toBeDisabled();
	await expect(
		main.getByLabel("Baseline run").locator(`option[value="${partial}"]`),
	).toHaveCount(1);
	expect(requests).toEqual([externalPath]);
});
