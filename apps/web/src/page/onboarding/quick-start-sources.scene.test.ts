import { Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { change, Command, expect as expectView, given, role, scene } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { init, Message, type Model, SaveQuickStartState, update as updateWith } from "./quick-start"
import { DEFAULT_QUICK_START_STATE, resolveQuickStartStep, STEP_IDS } from "./quick-start-state"
import { sourcesStep } from "./quick-start-sources-view"

// Safesight's wizard: the plan, then one step to connect sources and pick frameworks, then the Security hub.

const safesight = (): Model => ({
	...init("maple-onboarding-v6-org_1", false, false, "/", "org_1", "safesight").model,
	state: { ...DEFAULT_QUICK_START_STATE, completedSteps: { plan: true }, activeStep: "sources" },
})

/** An org that holds a plan. */
const update = (model: Model, message: Message) => updateWith(model, message, true)

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	model.state === null ? h.empty : sourcesStep(h, model.state, null)

const finishUrls = (result: ReturnType<typeof update>) =>
	Arr.flatMap(result.commands ?? [], (command) =>
		command.name === "FinishQuickStart" && "args" in command ? [command.args] : [],
	)

describe("the Safesight onboarding wizard", () => {
	test("walks the plan, then sources; Maple keeps its own five steps", () => {
		const model = safesight()
		expect(model.steps).toEqual(["plan", "sources"])
		expect(resolveQuickStartStep(DEFAULT_QUICK_START_STATE, false, model.steps)).toBe("plan")
		expect(resolveQuickStartStep(DEFAULT_QUICK_START_STATE, true, model.steps)).toBe("sources")
		expect(init("maple-onboarding-v6-org_1", false, false, "/", "org_1", "maple").model.steps).toEqual(
			STEP_IDS,
		)
	})

	test("each source opens its existing connect flow in a new tab", () => {
		scene(
			{ update, view },
			given(safesight()),
			expectView(role("link", { name: /Connect GitHub/ })).toHaveAttr(
				"href",
				"/sources/new?integration=github",
			),
			expectView(role("link", { name: /Connect GitHub/ })).toHaveAttr("target", "_blank"),
			expectView(role("link", { name: /Connect AWS/ })).toHaveAttr(
				"href",
				"/sources/new?integration=aws",
			),
			expectView(role("link", { name: /Connect Google Cloud/ })).toHaveAttr(
				"href",
				"/sources/new?integration=gcp",
			),
		)
	})

	test("picked frameworks are saved, and a second click unpicks one", () => {
		const picked = update(safesight(), Message.ToggledFramework({ framework: "soc2" })).model
		const both = update(picked, Message.ToggledFramework({ framework: "cis_aws" })).model
		expect(both.state?.frameworks).toEqual(["soc2", "cis_aws"])
		expect(update(both, Message.ToggledFramework({ framework: "soc2" })).model.state?.frameworks).toEqual(
			["cis_aws"],
		)
		scene(
			{ update, view },
			given(safesight()),
			change(role("checkbox", { name: "ISO 27001" }), "on"),
			Command.resolve(SaveQuickStartState, Message.CompletedSaveQuickStartState()),
			expectView(role("checkbox", { name: "ISO 27001" })).toBeChecked(),
		)
	})

	test("finishing lands on the Security hub", () => {
		const done = update(safesight(), Message.ClickedContinue({ step: "sources" }))
		expect(finishUrls(done)).toEqual([{ url: "/security" }])
	})
})
