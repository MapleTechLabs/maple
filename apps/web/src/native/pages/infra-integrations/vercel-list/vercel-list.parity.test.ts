// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Vercel list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it, vi } from "vitest"
import { orgId, VERCEL_STATES } from "./fixture-data"
import { vercelListFixtureLayer, vercelListFixtureProps } from "./fixtures"
import { VercelListPageNoDeps } from "./VercelListPage"

// The lab's Vercel fixtures read the clock when loaded: pin it first.
vi.hoisted(() => {
	vi.useFakeTimers({ toFake: ["Date"] })
	vi.setSystemTime(Date.UTC(2026, 9, 1, 12))
})

describe("vercel list parity", () => {
	it.each(VERCEL_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			VercelListPageNoDeps,
			vercelListFixtureProps(orgId, answers),
			vercelListFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
