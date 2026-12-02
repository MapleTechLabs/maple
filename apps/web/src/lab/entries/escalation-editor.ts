// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { escalationChainPageSpec } from "../../native/pages/alerts/escalation-chain"
import { chainIslandFixturePage } from "../../native/pages/alerts/escalation-chain/fixtures"
import {
	type ChainAnswers,
	CHAIN_STATES,
	EVERYDAY,
	routeIdOf,
} from "../../native/pages/alerts/escalation-chain/states"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/escalation-editor?item=<state>&data=worst`: the escalation chain editor (Effect UI) inside the
// real shell, over the same answers its parity baselines are drawn from.

const ITEMS = [
	"populated",
	"new",
	"new-picked",
	"inserted",
	"invalid",
	"save-failed",
	"delete",
	"delete-unused",
	"leave",
	"readonly",
	"long",
	"cannot-respond",
	"edit-failed",
	"bad-id",
] as const
type Item = (typeof ITEMS)[number]

const WORST_NAME =
	"Payments platform after-hours escalation for the EU region with leadership on the last step"

const answersOf = (item: Item, data: LabData): ChainAnswers => {
	const found = Option.getOrElse(
		Option.map(
			Arr.findFirst(CHAIN_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): ChainAnswers => ({}),
	)
	return data === "worst" && found.existing !== undefined && "ok" in found.existing
		? { ...found, existing: { ok: { ...found.existing.ok, name: WORST_NAME } } }
		: found
}

export const lab = nativeShellLab("Escalation chain editor", {
	path: "/lab/escalation-editor",
	items: ITEMS,
	route: AppRoute.AlertsEscalationChain({ chainId: routeIdOf(EVERYDAY), search: {} }),
	orgId: "org_lab_escalation_editor",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage("AlertsEscalationChain", chainIslandFixturePage(answers), {
			...escalationChainPageSpec,
			props: (_route, envelope) => ({
				chainId: answers.chainId ?? null,
				...envelope,
				// The grants come from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: true },
			}),
		})
	},
})
