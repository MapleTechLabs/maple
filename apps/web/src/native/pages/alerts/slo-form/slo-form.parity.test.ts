// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit SLO form drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { AlertDestinationId } from "@maple/domain/http"
import { SloPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { searchSlo } from "../../../../page/alerts/shared/slo-test-fixtures"
import { emptyForm, type Form } from "./form"
import { DESTINATION_ID, destinationRow, ORG } from "../../../../page/kit/alert-test-rows"
import { type SloFormAnswers, seededSloForm, sloFormFixtureLayer, sloFormFixtureProps } from "./fixtures"
import type { SloFormModel } from "./SloFormPage"

const failure = toLoadFailure(new Error("The API is down"))
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const EDITED = searchSlo({ target_percent: 99.7 })
const EDIT = { sloId: Schema.encodeSync(SloPublicId)(EDITED.id) }
const DESTINATION = Schema.decodeSync(AlertDestinationId)(DESTINATION_ID)

const loaded: SloFormAnswers = {
	grants: ENGINEER,
	services: ["checkout", "search"],
	destinations: [destinationRow()],
}
const READY = emptyForm({ name: "Checkout API", serviceName: "checkout" })
const typed = (fields: Partial<Form>): Partial<SloFormModel> => ({ form: { ...READY, ...fields } })

type State = Readonly<{
	answers: SloFormAnswers
	search?: { readonly sloId?: string; readonly serviceName?: string }
	seed?: Partial<SloFormModel>
}>

const STATES: ReadonlyArray<readonly [string, State]> = [
	["entry", { answers: { isSessionPending: true } }],
	[
		"prefilled-service",
		{
			answers: { grants: ENGINEER, services: ["checkout", "search"] },
			search: { serviceName: "checkout" },
		},
	],
	["new", { answers: loaded }],
	["ready", { answers: loaded, seed: typed({}) }],
	["latency", { answers: loaded, seed: typed({ sliType: "latency", thresholdMs: 1000 }) }],
	["custom-target", { answers: loaded, seed: typed({ target: "custom", customTarget: "99.8" }) }],
	["custom-invalid", { answers: loaded, seed: typed({ target: "custom", customTarget: "99.9999" }) }],
	["low-target", { answers: loaded, seed: typed({ target: "custom", customTarget: "90" }) }],
	["lowest-target", { answers: loaded, seed: typed({ target: "custom", customTarget: "50" }) }],
	["window-7", { answers: loaded, seed: typed({ target: "99.99", windowDays: 7 }) }],
	["alerting-off", { answers: loaded, seed: typed({ alertingEnabled: false }) }],
	[
		"picked",
		{
			answers: loaded,
			seed: typed({ criticalDestinationIds: [DESTINATION], warningDestinationIds: [DESTINATION] }),
		},
	],
	["unknown-destination", { answers: { grants: ENGINEER, destinations: [] } }],
	["saving", { answers: loaded, seed: { ...typed({}), isSaving: true } }],
	["save-failed", { answers: loaded, seed: { ...typed({}), saveFailure: failure } }],
	["member", { answers: { grants: MEMBER } }],
	["edit-loading", { answers: { grants: ENGINEER }, search: EDIT }],
	["edit-failed", { answers: { grants: ENGINEER, existing: Effect.fail(failure) }, search: EDIT }],
	["edit-loaded", { answers: { ...loaded, existing: Effect.succeed(EDITED) }, search: EDIT }],
	["edit-member", { answers: { grants: MEMBER, existing: Effect.succeed(EDITED) }, search: EDIT }],
]

describe("SLO form parity", () => {
	it.each(STATES)("draws %s", async (name, state) => {
		const html = await componentHtml(
			seededSloForm(state.seed ?? {}),
			sloFormFixtureProps(ORG, state.search ?? {}, state.answers),
			sloFormFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
