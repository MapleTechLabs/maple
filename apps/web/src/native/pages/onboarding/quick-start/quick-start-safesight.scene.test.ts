// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Safesight's wizard: the plan, then one step to connect the sources findings come from, then the
// Security hub. The Maple build keeps its five steps.
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { afterEach, describe, expect, it, vi } from "vitest"

afterEach(() => {
	vi.unstubAllEnvs()
})

/** The page's modules as a build of `brand` loads them. */
const loadFor = async (brand: string) => {
	vi.stubEnv("VITE_BRAND", brand)
	vi.resetModules()
	const fixtures = await import("./scene-fixtures")
	const messages = await import("./messages")
	const requests = await import("../../../app-requests")
	const state = await import("../../../model/onboarding/quick-start-state")
	return { ...fixtures, ...messages, ...requests, ...state }
}

const link = (name: RegExp) => HtmlLocator.role("link", { name })

describe("the Safesight onboarding wizard", () => {
	it("walks the plan, then sources; Maple keeps its own five steps", async () => {
		const safesight = await loadFor("safesight")
		expect(safesight.resolveQuickStartStep(safesight.DEFAULT_QUICK_START_STATE, false)).toBe("plan")
		expect(safesight.resolveQuickStartStep(safesight.DEFAULT_QUICK_START_STATE, true)).toBe("sources")
		const maple = await loadFor("")
		expect(maple.resolveQuickStartStep(maple.DEFAULT_QUICK_START_STATE, true)).toBe("stack")
	})

	it("a save left on a Maple-only step resumes on a Safesight step, never Maple's live or team screens", async () => {
		const safesight = await loadFor("safesight")
		for (const activeStep of ["stack", "connect", "live", "team"] as const) {
			const saved = {
				...safesight.DEFAULT_QUICK_START_STATE,
				activeStep,
				completedSteps: { plan: true },
			}
			expect(safesight.resolveQuickStartStep(saved, true)).toBe("sources")
		}
	})

	it("each source opens its existing connect flow in a new tab", async () => {
		const m = await loadFor("safesight")
		await expect(
			m.scene(
				m.entered(m.PROPS, m.atStep("sources", { plan: true }), (s) =>
					s
						.expect(link(/Connect: GitHub/))
						.toHaveAttribute("href", "/sources/new?integration=github")
						.expect(link(/Connect: GitHub/))
						.toHaveAttribute("target", "_blank")
						.expect(link(/Connect: AWS/))
						.toHaveAttribute("href", "/sources/new?integration=aws")
						.expect(link(/Connect: Google Cloud/))
						.toHaveAttribute("href", "/sources/new?integration=gcp"),
				),
			),
		).resolves.toBeUndefined()
	})

	it("finishing lands on the Security hub", async () => {
		const m = await loadFor("safesight")
		await expect(
			m.scene(
				m.entered(m.PROPS, m.atStep("sources", { plan: true }), (s) =>
					s
						.click(HtmlLocator.role("button", { name: /Go to findings/ }))
						.expectHas(m.Navigate.make({ url: "/security", isReplace: true }))
						.resolve(m.TrackStepCompleted, m.QuickStartMessage.Completed())
						.resolve(m.SaveQuickStartState, m.QuickStartMessage.Completed())
						.resolve(m.Navigate, Component.noop),
				),
			),
		).resolves.toBeUndefined()
	})
})
