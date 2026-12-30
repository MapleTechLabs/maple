import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../island"
import { hubPageSpec } from "../pages/alerts/hub"
import { hubFixtureProps, hubIslandFixturePage } from "../pages/alerts/hub/fixtures"
import { HUB_STATES, type HubAnswers } from "../pages/alerts/hub/states"
import { TAB_LABEL } from "../pages/alerts/hub/view"
import { hubAt } from "../kit/alert-test-rows"
import { hrefOf } from "../route"
import type { LabEntry } from "./define"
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

/** The section's trail, as `HubPage` reports it: a report sent while the lab mounts reaches no root yet. */
const breadcrumbsOf = ({ tab = "inbox" }: NonNullable<HubAnswers["at"]> = {}) => [
	...(tab === "uptime" || tab === "slos" ? [] : [{ label: "Alerts", href: "/alerts" }]),
	{ label: TAB_LABEL[tab] },
]

type HubItems = ReadonlyArray<readonly [string, HubAnswers]>

/** The full hub lab's states, a section's own populated one (`slos`) before its variants. */
const ALL_STATES: HubItems = [...Arr.filter(HUB_STATES, ([name]) => name in TAB_LABEL), ...HUB_STATES]

const pathOf = (href: string) => new URL(href, window.location.origin).pathname

/** The lab state that draws the hub section at `pathname`: one of this lab's, else the full hub lab's. */
const labHrefAt = (pathname: string, path: string, items: HubItems) => {
	const itemAt = (candidates: HubItems) =>
		Arr.findFirst(candidates, ([, answers]) => pathOf(hrefOf(hubAt(answers.at))) === pathname)
	return Option.orElse(
		Option.map(itemAt(items), ([item]) => `${path}?item=${item}`),
		() => Option.map(itemAt(ALL_STATES), ([item]) => `/lab/alerts-hub?item=${item}`),
	)
}

/** Keeps a link to a hub section in the lab: its real route needs a session. */
const keepSectionLinksInLab = (container: HTMLElement, path: string, items: HubItems) =>
	container.addEventListener(
		"click",
		(event) => {
			const link = event.target instanceof Element ? event.target.closest("a[href]") : null
			if (!(link instanceof HTMLAnchorElement) || event.button !== 0 || event.metaKey || event.ctrlKey)
				return
			Option.map(labHrefAt(link.pathname, path, items), (href) => {
				event.preventDefault()
				event.stopPropagation()
				window.location.assign(href)
			})
		},
		true,
	)

export const hubNativeLab = <const Item extends string>(
	title: string,
	options: Readonly<{
		path: string
		items: readonly [readonly [Item, HubAnswers], ...ReadonlyArray<readonly [Item, HubAnswers]>]
	}>,
): LabEntry => {
	const answersOf = (item: Item, data: LabData): HubAnswers => {
		const found = Arr.findFirst(options.items, ([name]) => name === item)
		const answers = found._tag === "Some" ? found.value[1] : options.items[0][1]
		return data === "worst" ? worstOf(answers) : answers
	}
	const [first, ...rest] = Arr.map(options.items, ([name]) => name)
	const lab = nativeShellLab(title, {
		path: options.path,
		items: [first, ...rest],
		route: (item) => hubAt(answersOf(item, "demo").at),
		orgId: "org_lab_alerts_hub",
		page: (item, data) => {
			const answers = answersOf(item, data)
			return defineNativePage("AlertsHub", hubIslandFixturePage(answers), {
				...hubPageSpec,
				breadcrumbs: breadcrumbsOf(answers.at),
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
							hasSmartAlerts:
								answers.hasSmartAlerts ?? envelope.context.hasSmartAlerts ?? false,
						},
					}
				},
			})
		},
	})
	return {
		...lab,
		start: (container) => {
			keepSectionLinksInLab(container, options.path, options.items)
			lab.start(container)
		},
	}
}
