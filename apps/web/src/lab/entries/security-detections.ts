// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { detectionsPageSpec } from "../../native/pages/security/detections"
import {
	DETECTIONS_STATES,
	type DetectionsFixture,
	detectionsIslandFixturePage,
} from "../../native/pages/security/detections/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/security-detections?item=<state>`: the Detections page (Effect UI) in the real shell, over the
// answers its parity baselines are drawn from. The hosted product: the session's grants decide.

const ITEMS = ["detections", "detections-empty", "detections-member", "detections-error"] as const

const fixtureOf = (name: string): DetectionsFixture =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(DETECTIONS_STATES, ([state]) => state === name),
			([, fixture]) => fixture,
		),
		(): DetectionsFixture => ({ grants: "admin", list: null }),
	)

export const lab = nativeShellLab("Security detections", {
	path: "/lab/security-detections",
	items: ITEMS,
	route: AppRoute.SecurityDetections(),
	orgId: "org_lab",
	page: (item) =>
		defineNativePage("SecurityDetections", detectionsIslandFixturePage(fixtureOf(item)), {
			...detectionsPageSpec,
			props: (_route, envelope) => ({
				...envelope,
				context: { ...envelope.context, requiresSession: true, hasSecurityPosture: true },
			}),
		}),
})
