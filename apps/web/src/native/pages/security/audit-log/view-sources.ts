// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The audit log's sources (Effect UI): every platform that can feed it, whether it does, and the way
// to turn on the ones that do not. Answers "what is in here, and what else could be".
import { AuditTrailProvider } from "@maple/domain/audit-trail"
import type {
	AuditTrailSource,
	AuditTrailSourcesResponse,
	AuditTrailSourceState,
} from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ListRow } from "@maple/views/kit/ListRow"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { IntegrationBrand } from "../../../../page/kit/integration-empty"
import { providerBrand } from "../../../../page/security/kit/audit-brands"
import { providerLabel } from "../../../../page/security/kit/audit-labels"
import { AppRoute, hrefOf } from "../../../../route"
import { isDataIntegration } from "../../../../route/data-integrations"
import { IntegrationIconPlate } from "../../../kit/IntegrationEmpty"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { Search } from "./derive"
import { AuditLogMessage as Msg } from "./messages"

type H = Html.H<Msg>
export type Clock = Readonly<{ nowMs: number; timeZone: string }>

type SourceCopy = Readonly<{
	brand: IntegrationBrand
	/** What the platform's events are about. */
	sends: string
	/** What to do when the platform is connected but its audit feed is off. */
	turnOn: string
	/** What to do when the platform is not connected. */
	connect: string
}>

/** The platforms this build knows how to set up; Maple's own feed has nothing to set up. */
const COPY = {
	maple: {
		brand: providerBrand("maple"),
		sends: "Changes made in Maple, and requests it refused",
		turnOn: "",
		connect: "",
	},
	vercel: {
		brand: providerBrand("vercel"),
		sends: "Team actions: env vars, domains, members, tokens",
		turnOn: "Turn on the Audit log drain in the Vercel integration.",
		connect: "Connect a Vercel team and turn on its Audit log drain.",
	},
	gcp: {
		brand: providerBrand("gcp"),
		sends: "Admin Activity and Policy Denied audit logs",
		turnOn: "Turn on log forwarding: admin activity arrives through the log sink.",
		connect: "Connect a project or organization with log forwarding on.",
	},
	aws: {
		brand: providerBrand("aws"),
		sends: "CloudTrail management changes: IAM, keys, sign-ins, resources",
		// Holds whether the switch is off or on but not granted yet: the flow shows which, and the script.
		turnOn: "Turn on Audit log on the AWS connection, then update its stack.",
		connect: "Connect an AWS account with Audit log on.",
	},
	github: {
		brand: providerBrand("github"),
		sends: "Members, teams, repositories, branch protections, rulesets and deploy keys",
		turnOn: "Turn on Audit log on the GitHub source in Sources.",
		connect: "Install the Maple GitHub App on your organization.",
	},
	fleet: {
		brand: providerBrand("fleet"),
		sends: "Fleet admin activity: users, policies, queries, scripts and settings",
		turnOn: "",
		connect: "Connect your Fleet server with a read-only API token.",
	},
} satisfies Record<AuditTrailProvider, SourceCopy>

/** A platform a newer writer added: its events still show, with nothing to set up. */
const isProvider = Schema.is(AuditTrailProvider)

const copyOf = (provider: string): SourceCopy =>
	isProvider(provider)
		? COPY[provider]
		: { brand: providerBrand(provider), sends: "Audit events", turnOn: "", connect: "" }

const STATE = {
	built_in: { label: "Built in", tone: "ok" },
	receiving: { label: "Receiving", tone: "ok" },
	waiting: { label: "No events yet", tone: "info" },
	off: { label: "Audit feed off", tone: "neutral" },
	failing: { label: "Failing", tone: "crit" },
	not_connected: { label: "Not connected", tone: "neutral" },
} as const satisfies Record<AuditTrailSourceState, { label: string; tone: string }>

/** Data integrations connect in Sources; the rest (Fleet) on their integrations page. */
const setupHref = (provider: string) =>
	isDataIntegration(provider)
		? hrefOf(AppRoute.SourcesNew({ search: { integration: provider } }))
		: hrefOf(AppRoute.Integrations({ search: { integration: provider } }))

const eventCount = (events: number) => `${events.toLocaleString("en-US")} event${events === 1 ? "" : "s"}`

/** The line under the platform's name: what it sends, then how it is doing or what to do. */
const SourceMeta = (h: H, source: AuditTrailSource, windowDays: number, clock: Clock) => {
	const copy = copyOf(source.provider)
	const status: ReadonlyArray<View.Content<Msg> | string> =
		source.state === "failing"
			? [source.problem ?? "The feed reports an error. Open the integration to see why."]
			: source.state === "off"
				? [copy.turnOn]
				: source.state === "not_connected"
					? [copy.connect]
					: source.lastEventAt === null
						? source.state === "waiting"
							? ["On. Events show up the next time someone acts there."]
							: [`Nothing in the last ${windowDays} days`]
						: [
								`${eventCount(source.events)} in ${windowDays} days, last `,
								RelativeTime(h, { value: source.lastEventAt, ...clock }),
							]
	return VStack(h, { gap: "0.5" }).children(
		Typography(h, { size: "xs", tone: "muted" }).children(
			source.account === null ? copy.sends : `${copy.sends} · ${source.account}`,
		),
		Typography(h, { size: "xs", tone: source.state === "failing" ? "destructive" : "muted" }).children(
			...status,
		),
	)
}

const StateMark = (h: H, state: AuditTrailSourceState) =>
	HStack(h, { gap: "1.5", align: "center", className: "whitespace-nowrap" }).children(
		StatusDot(h, { tone: STATE[state].tone }),
		// A phone has no room beside the description: there the dot shows and the label is read out.
		Typography(h, { size: "xs", tone: "muted", className: "sr-only sm:not-sr-only" }).children(
			STATE[state].label,
		),
	)

/** Filters the list to the platform when it has events; otherwise opens its setup. */
const sourceAction = (h: H, source: AuditTrailSource, search: Search): ReadonlyArray<View.Content<Msg>> => {
	const name = providerLabel(source.provider)
	if (source.state === "not_connected")
		return [
			LinkButton(h, { variant: "outline", size: "sm", href: setupHref(source.provider) }, [
				`Connect ${name}`,
			]),
		]
	if (source.state === "off" || source.state === "failing")
		return [
			LinkButton(h, { variant: "outline", size: "sm", href: setupHref(source.provider) }, [
				source.state === "off" ? "Turn on" : "Open integration",
			]),
		]
	if (source.events === 0 || search.provider === source.provider) return []
	return [
		Button(h, { variant: "ghost", size: "sm" }, ["View events"])
			.attr("aria-label", `Show only ${name} events`)
			.on("click", Msg.ChangedFilter({ filter: "provider", value: source.provider })),
	]
}

const SourceRow = (h: H, source: AuditTrailSource, windowDays: number, search: Search, clock: Clock) =>
	ListRow(h, {
		as: "li",
		divided: true,
		wrapMeta: true,
		leading: IntegrationIconPlate(h, copyOf(source.provider).brand, {
			size: 16,
			plateClassName: "size-8 rounded-md",
		}),
		title: providerLabel(source.provider),
		meta: SourceMeta(h, source, windowDays, clock),
		trailing: [StateMark(h, source.state), ...sourceAction(h, source, search)],
	}).key(source.provider)

/** How many platforms send events, for the header: "2 of 3 sending". */
const sendingCount = (sources: ReadonlyArray<AuditTrailSource>) =>
	`${Arr.filter(sources, (source) => source.events > 0).length} of ${sources.length} sending`

/**
 * The sources panel above the list. Nothing while it loads, so the list does not jump twice; a
 * failed read says so in one line, since the list below still works without it.
 */
export const sourcesPanel = (
	h: H,
	sources: AsyncResult.AsyncResult<AuditTrailSourcesResponse, unknown>,
	search: Search,
	clock: Clock,
): ReadonlyArray<View.Content<Msg>> =>
	AsyncResult.isInitial(sources)
		? []
		: !AsyncResult.isSuccess(sources)
			? [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Couldn't load which platforms feed the audit log. Try again from the list below.",
					),
				]
			: [
					Panel(h, { className: "overflow-hidden" }).children(
						PanelHeader(h, {
							title: "Sources",
							action: Typography(h, { size: "xs", tone: "muted" }).children(
								`${sendingCount(sources.value.sources)} · last ${sources.value.windowDays} days`,
							),
						}),
						h.ul
							.attr("aria-label", "Audit log sources")
							.children(
								...Arr.map(sources.value.sources, (source) =>
									SourceRow(h, source, sources.value.windowDays, search, clock),
								),
							),
					),
				]
