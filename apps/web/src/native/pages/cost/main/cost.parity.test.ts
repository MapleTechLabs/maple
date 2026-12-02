// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Cost page drew (`__parity__/<state>.html`).
//
// Intended differences, each kept to its element:
// - a dialog the Foldkit page opened was drawn on its first entry frame (`data-starting-style`); a
//   server render draws it open and settled, so the baselines drop that attribute;
// - `link-service`, `link-saving` and `link-failed` typed into the service autocomplete, whose open
//   list a static render cannot draw: `link-dialog.scene.test.ts` holds those states on a scene.
//
// A dialog step that holds what was typed or refused (a component of its own) is drawn alone over
// its seeded Model and put where the page drew it fresh, so the page around it is held too.
import { awaitHighlighter } from "@maple/views/lib/highlight"
import * as Field from "@maple/views/kit/Field"
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { Array as Arr, Effect, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { CredentialStepDef, credentialStepImpl } from "./add-source/CredentialStep"
import { GcpStepDef, gcpStepImpl } from "./add-source/GcpStep"
import { GithubStepDef, githubStepImpl } from "./add-source/GithubStep"
import { PlanetScaleStepDef, planetScaleStepImpl } from "./add-source/PlanetScaleStep"
import { RequestStepDef, requestStepImpl } from "./add-source/RequestStep"
import { VercelStepDef, vercelStepImpl } from "./add-source/VercelStep"
import { COST_ORG, costFixtureLayer, costFixtureProps, costSeed, seededCostPage } from "./fixtures"
import { type NativeState, nativeStateOf, type StepSeed, typed } from "./native-states"
import { COST_STATES } from "./states"

const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

const STARTING_STYLE = / data-starting-style=""/g

const baseline = (state: string) =>
	Str.replace(STARTING_STYLE, "")(BASELINES[`./__parity__/${state}.html`] ?? "")

/** Held on a scene instead: the autocomplete's open list after typing. */
const SCENE_ONLY = ["link-service", "link-saving", "link-failed"]

// The GCP step's commands are drawn highlighted, once the highlighter loaded.
beforeAll(() => Effect.runPromise(awaitHighlighter))

const STEP_PROPS = { orgId: COST_ORG, open: true, opening: 1 }

/** The step drawn fresh and drawn over its seed, under the state's fixture. */
const stepRenders = (state: NativeState, step: StepSeed): Promise<ReadonlyArray<string>> => {
	const layer = costFixtureLayer(state.answers)
	switch (step._tag) {
		case "Credential": {
			const props = { ...STEP_PROPS, provider: step.provider, isReplacing: false }
			return Promise.all([
				componentHtml(CredentialStepDef.make(credentialStepImpl), props, layer),
				componentHtml(
					CredentialStepDef.make({
						...credentialStepImpl,
						init: ($) =>
							$.set({ draft: typed(step.draft), error: step.error, isSaving: step.isSaving }),
					}),
					props,
					layer,
				),
			])
		}
		case "Github":
			return Promise.all([
				componentHtml(GithubStepDef.make(githubStepImpl), STEP_PROPS, layer),
				componentHtml(
					GithubStepDef.make({
						...githubStepImpl,
						init: ($) => $.set({ read: 0, adding: step.adding, refusal: step.refusal }),
					}),
					STEP_PROPS,
					layer,
				),
			])
		case "Vercel":
			return Promise.all([
				componentHtml(VercelStepDef.make(vercelStepImpl), STEP_PROPS, layer),
				componentHtml(
					VercelStepDef.make({
						...vercelStepImpl,
						init: ($) => $.set({ read: 0, isSaving: false, error: step.error }),
					}),
					STEP_PROPS,
					layer,
				),
			])
		case "PlanetScale":
			return Promise.all([
				componentHtml(PlanetScaleStepDef.make(planetScaleStepImpl), STEP_PROPS, layer),
				componentHtml(
					PlanetScaleStepDef.make({
						...planetScaleStepImpl,
						init: ($) => $.set({ read: 0, isSaving: false, error: step.error }),
					}),
					STEP_PROPS,
					layer,
				),
			])
		case "Gcp":
			return Promise.all([
				componentHtml(GcpStepDef.make(gcpStepImpl), STEP_PROPS, layer),
				componentHtml(
					GcpStepDef.make({
						...gcpStepImpl,
						init: ($) =>
							$.set({
								read: 0,
								connectorId: null,
								table: typed(step.table),
								error: step.error,
								isSaving: false,
							}),
					}),
					STEP_PROPS,
					layer,
				),
			])
		case "Request": {
			const props = { ...STEP_PROPS, subject: step.subject }
			return Promise.all([
				componentHtml(RequestStepDef.make(requestStepImpl), props, layer),
				componentHtml(
					RequestStepDef.make({
						...requestStepImpl,
						init: ($) =>
							$.set({
								subject: Field.init(step.subject),
								note: step.note,
								isSending: false,
								error: null,
							}),
					}),
					props,
					layer,
				),
			])
		}
		case "Link":
			return Promise.resolve(["", ""])
	}
}

/** The page's HTML, with the seeded step in place of the fresh one. */
const nativeHtml = async (state: NativeState): Promise<string> => {
	const page = await componentHtml(
		seededCostPage(costSeed(state.seed)),
		costFixtureProps(state.answers),
		costFixtureLayer(state.answers),
	)
	if (state.step === undefined) return page
	const [fresh = "", seeded = ""] = await stepRenders(state, state.step)
	// The page draws the step once: split around it and put the seeded one between.
	const [before, ...after] = Str.split(fresh)(page)
	return after.length !== 1
		? `the fresh step is not in the page once`
		: `${before ?? ""}${seeded}${after[0] ?? ""}`
}

const STATIC_STATES = Arr.filter(COST_STATES, ([name]) => !Arr.contains(SCENE_ONLY, name))

describe("cost page parity", () => {
	it.each(STATIC_STATES)("%s matches the Foldkit page", async (name, state) => {
		const html = await nativeHtml(nativeStateOf(state))
		expect(firstDifference(baseline(name), html)).toBeNull()
	})
})
