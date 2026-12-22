import { SloPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { searchSlo } from "../../pages/alerts/model/shared/slo-test-fixtures"
import { emptyForm, type Form } from "../../pages/alerts/slo-form/form"
import { destinationRow } from "../../kit/alert-test-rows"
import { defineNativePage } from "../../island"
import { sloFormPageSpec } from "../../pages/alerts/slo-form"
import { type SloFormAnswers, sloFormIslandFixturePage } from "../../pages/alerts/slo-form/fixtures"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/slo-form?item=<state>&data=worst`: the SLO form (Effect UI) inside the real shell, over
// fixtures. `low-target` reads the capped burn factors of a 90% target; `invalid` a 100% one;
// `member` is told which permission the form needs; `services-failed` could not read the services.

const ITEMS = ["new", "low-target", "invalid", "edit", "member", "services-failed"] as const
type Item = (typeof ITEMS)[number]

const EDITED = searchSlo({ target_percent: 99.7 })
const WORST_NAME =
	"Checkout API availability for the EU payments cluster behind the legacy gateway and its retries"

const answersOf = (item: Item): SloFormAnswers => {
	const answers: SloFormAnswers = {
		grants: Policy.grantsOf([item === "member" ? "org:member" : "org:engineer"]),
		services: ["checkout", "search", "payments"],
		destinations: [destinationRow()],
	}
	if (item === "services-failed")
		return { ...answers, servicesFailure: toLoadFailure(new Error("The warehouse timed out")) }
	return item === "edit" ? { ...answers, existing: Effect.succeed(EDITED) } : answers
}

const formOf = (item: Item, data: LabData): Form | null => {
	const named = emptyForm({
		name: data === "worst" ? WORST_NAME : "Checkout API",
		serviceName: "checkout",
		environments: "production",
	})
	switch (item) {
		case "new":
			return named
		case "low-target":
			return { ...named, target: "custom", customTarget: "90" }
		case "services-failed":
			return emptyForm({ name: "Checkout API" })
		case "invalid":
			return emptyForm({ environments: "production", target: "custom", customTarget: "100" })
		case "edit":
		case "member":
			return null
	}
}

export const lab = nativeShellLab("SLO form", {
	path: "/lab/slo-form",
	items: ITEMS,
	route: AppRoute.AlertsSloNew({ search: {} }),
	orgId: "org_lab_slo_form",
	page: (item, data) =>
		defineNativePage(
			"AlertsSloNew",
			sloFormIslandFixturePage(answersOf(item), { form: formOf(item, data) }),
			{
				...sloFormPageSpec,
				// The edit state reads the route the edit link opens.
				props: (route, envelope) => ({
					search:
						item === "edit" ? { sloId: Schema.encodeSync(SloPublicId)(EDITED.id) } : route.search,
					...envelope,
					// The member reads their grants from the session, as with Clerk.
					context: {
						...envelope.context,
						requiresSession: item === "member" || envelope.context.requiresSession,
					},
				}),
			},
		),
})
