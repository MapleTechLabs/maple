// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr } from "effect"
import { defineNativePage } from "../native/island"
import { hubPageSpec } from "../native/pages/alerts/hub"
import { hubFixtureProps, hubIslandFixturePage } from "../native/pages/alerts/hub/fixtures"
import type { HubAnswers } from "../native/pages/alerts/hub/states"
import { hubAt } from "../page/kit/alert-test-rows"
import type { LabData } from "./native-shell-program"
import { nativeShellLab } from "./native-shell-lab"

// The alerts hub (Effect UI) inside the real shell over its state fixtures, one lab per path. Each
// item names the answers its reads give; `?data=worst` stretches every name the rows show.

const LONG = " for the EU payments cluster, weekdays, weekends and the long holiday freeze"

/** The answers with every rule, destination and incident name stretched past the row. */
const worstOf = (answers: HubAnswers): HubAnswers => ({
	...answers,
	...(answers.rules === undefined
		? {}
		: { rules: Arr.map(answers.rules, (rule) => ({ ...rule, name: `${rule.name}${LONG}` })) }),
	...(answers.incidents === undefined
		? {}
		: {
				incidents: Arr.map(answers.incidents, (incident) => ({
					...incident,
					rule_name: `${incident.rule_name}${LONG}`,
				})),
			}),
	...(answers.destinations === undefined
		? {}
		: {
				destinations: Arr.map(answers.destinations, (destination) => ({
					...destination,
					name: `${destination.name}${LONG}`,
				})),
			}),
})

export const hubNativeLab = <const Item extends string>(
	title: string,
	options: Readonly<{
		path: string
		items: readonly [readonly [Item, HubAnswers], ...ReadonlyArray<readonly [Item, HubAnswers]>]
	}>,
) => {
	const answersOf = (item: Item, data: LabData): HubAnswers => {
		const found = Arr.findFirst(options.items, ([name]) => name === item)
		const answers = found._tag === "Some" ? found.value[1] : options.items[0][1]
		return data === "worst" ? worstOf(answers) : answers
	}
	const [first, ...rest] = Arr.map(options.items, ([name]) => name)
	return nativeShellLab(title, {
		path: options.path,
		items: [first, ...rest],
		route: hubAt(options.items[0][1].at),
		orgId: "org_lab_alerts_hub",
		page: (item, data) => {
			const answers = answersOf(item, data)
			return defineNativePage("AlertsHub", hubIslandFixturePage(answers), {
				...hubPageSpec,
				// The lab's section and filters are the item's, whatever the shell's route says.
				props: (_route, envelope) => {
					const fixture = hubFixtureProps(envelope.context.orgId, answers)
					return {
						tab: fixture.tab,
						search: fixture.search,
						...envelope,
						// The grants come from the session, as with Clerk.
						context: {
							...envelope.context,
							requiresSession: true,
							...(answers.audience === undefined ? {} : { audience: answers.audience }),
						},
					}
				},
			})
		},
	})
}
