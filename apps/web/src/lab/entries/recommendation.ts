// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Effect } from "effect"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { defineNativePage } from "../../native/island"
import { recommendationPageSpec } from "../../native/pages/recommendations"
import {
	FIXTURE_UUID,
	recommendationFixture,
	recommendationIslandFixturePage,
} from "../../native/pages/recommendations/fixtures"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/recommendation?item=<state>&data=worst`: the recommendation page (Effect UI) inside the
// real shell, one state at a time, over fixtures.

const ITEMS = [
	"rename-open",
	"double-emission-open",
	"naming-dismissed",
	"rename-applied",
	"loading",
	"failed",
	"not-found",
] as const
type Item = (typeof ITEMS)[number]

/** What each state's list query answers; `null` never answers (the page still loading). */
const listOf = (item: Item, data: LabData) => {
	switch (item) {
		case "rename-open":
			return Effect.succeed([recommendationFixture("rename", "open", data)])
		case "double-emission-open":
			return Effect.succeed([recommendationFixture("double-emission", "open", data)])
		case "naming-dismissed":
			return Effect.succeed([recommendationFixture("naming", "dismissed", data)])
		case "rename-applied":
			return Effect.succeed([recommendationFixture("rename", "applied", data)])
		case "loading":
			return null
		case "failed":
			return Effect.fail(
				toLoadFailure(
					new Error(
						data === "worst"
							? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /v2/recommendations?limit=500&include=usage"
							: "The API is down",
					),
				),
			)
		case "not-found":
			return Effect.succeed([])
	}
}

export const lab = nativeShellLab("Recommendation", {
	path: "/lab/recommendation",
	items: ITEMS,
	route: AppRoute.Recommendation({ recommendationKey: FIXTURE_UUID }),
	orgId: "org_lab_recommendation",
	page: (item, data) =>
		defineNativePage(
			"Recommendation",
			recommendationIslandFixturePage(listOf(item, data)),
			recommendationPageSpec,
		),
})
