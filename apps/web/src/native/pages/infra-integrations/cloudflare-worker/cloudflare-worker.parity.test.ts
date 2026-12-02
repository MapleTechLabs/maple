// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Worker page drew (`__parity__/<state>.html`).
// Intended difference: the two text links take `text-xs` from TextLink's `size` (the design lint keeps
// type out of className), so it sits earlier in their class lists; the classes are the same.
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { WORKER_STATES } from "./fixture-data"
import { workerFixtureLayer, workerFixtureProps } from "./fixtures"
import { WorkerPageNoDeps } from "./WorkerPage"

describe("cloudflare worker parity", () => {
	it.each(WORKER_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			WorkerPageNoDeps,
			workerFixtureProps("org_acme", answers),
			workerFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
