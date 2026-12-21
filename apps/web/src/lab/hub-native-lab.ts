import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../island"
import { hubPageSpec } from "../pages/alerts/hub"
import { hubFixtureProps, hubIslandFixturePage } from "../pages/alerts/hub/fixtures"
import type { HubAnswers } from "../pages/alerts/hub/states"
import { hubAt } from "../kit/alert-test-rows"
import type { LabData } from "./lab-state"
import { nativeShellLab } from "./native-shell-lab"

// The alerts hub (Effect UI) inside the real shell over its state fixtures, one lab per path. Each
// item names the answers its reads give; `?data=worst` stretches every name the rows show.

const LONG = " for the EU payments cluster, weekdays, weekends and the long holiday freeze"

const stretched = <A>(rows: ReadonlyArray<A> | undefined, stretch: (row: A) => A) =>
	Option.getOrUndefined(Option.map(Option.fromUndefinedOr(rows), (rows) => Arr.map(rows, stretch)))

/** The answers with every rule, destination and incident name stretched past the row. */
const worstOf = (answers: HubAnswers): HubAnswers => ({
	...answers,
	rules: stretched(answers.rules, (rule) => ({ ...rule, name: `${rule.name}${LONG}` })),
	incidents: stretched(answers.incidents, (incident) => ({
		...incident,
		rule_name: `${incident.rule_name}${LONG}`,
	})),
	destinations: stretched(answers.destinations, (destination) => ({
		...destination,
		name: `${destination.name}${LONG}`,
	})),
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
							audience: answers.audience ?? envelope.context.audience,
							hasAlertFlows: answers.hasAlertFlows ?? envelope.context.hasAlertFlows,
							hasSmartAlerts: answers.hasSmartAlerts ?? envelope.context.hasSmartAlerts ?? false,
						},
					}
				},
			})
		},
	})
}
