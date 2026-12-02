// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The connected Vercel card's sections, as `view-vercel`: what Maple receives, the projects, the token. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { VercelIntegrationStatus, VercelProjectStatus } from "@maple/domain/http"
import { Button } from "@maple/views/kit/Button"
import { choiceCheckClass } from "@maple/views/kit/ChoiceCard"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/ui/rule"
import { Array as Arr, Order, String as Str } from "effect"
import {
	drainState,
	VERCEL_DRAINS,
} from "../../../../page/infra-integrations/vercel/integration/vercel-model"
import { AppRoute, hrefOf } from "../../../../route"
import { ColumnHead, DataTable } from "../../../kit/DataTable"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionHeading } from "../../../kit/SectionHeading"
import type { ProviderCardProps } from "../detail/provider-card"
import { VercelCardMessage as Msg } from "./vercel-model"

type H = Html.H<Msg>
type Props = ProviderCardProps
type Status = VercelIntegrationStatus

/** A control only admins may use: drawn locked, with the denial, for everyone else. */
export const Manage = (h: H, props: Props, control: (isDisabled: boolean) => View.Content<Msg>) =>
	GatedControl(h, props, "integrations:manage", control)

/** A button that sends `message` unless it is drawn disabled. */
export const onClickUnless = <B extends { on: (event: "click", message: Msg) => B }>(
	button: B,
	isDisabled: boolean,
	message: Msg,
): B => (isDisabled ? button : button.on("click", message))

const TONE_TEXT = { ok: "muted", warn: "warning", crit: "error", neutral: "muted" } as const

/** A titled block of the page: the heading, a one-line hint and its action, then the body. */
const Section = (
	h: H,
	options: Readonly<{ title: string; hint: string; action: View.Content<Msg> }>,
	...children: ReadonlyArray<View.Content<Msg>>
) =>
	VStack(h, { as: "section", gap: "3" }).children(
		HStack(h, { gap: "3", justify: "between", align: "end", wrap: true }).children(
			VStack(h, { gap: "0.5", shrink: true }).children(
				SectionHeading(h, { title: options.title }),
				Typography(h, { as: "p", size: "xs", tone: "muted" }).children(options.hint),
			),
			options.action,
		),
		...children,
	)

const ConfigureButton = (h: H, props: Props, label: string) =>
	Manage(h, props, (isDisabled) =>
		onClickUnless(
			Button(h, { size: "sm", variant: "outline", isDisabled }, [label]),
			isDisabled,
			Msg.ClickedConfigure({ target: "configure" }),
		),
	)

/** What each drain carries, and the part of Maple it feeds. */
const SIGNALS = {
	logs: {
		title: "Logs",
		carries: "Requests, status, cache, WAF, function logs",
		powers: "Traffic, errors, cache",
	},
	traces: {
		title: "Traces",
		carries: "Edge routing, function invocations, cold starts",
		powers: "Latency, cold starts, calls out",
	},
	aiGateway: {
		title: "AI Gateway",
		carries: "Model, tokens, cost, failovers per request",
		powers: "AI spend, agent sessions",
	},
	speedInsights: {
		title: "Speed Insights",
		carries: "LCP, INP, CLS, FCP, TTFB from real browsers",
		powers: "Real users",
	},
	webAnalytics: {
		title: "Web Analytics",
		carries: "Page views, referrers, countries, custom events",
		powers: "Real users",
	},
	auditLog: {
		title: "Audit log",
		carries: "Team actions: env vars, domains, members",
		powers: "Security audit log, for roles that read it",
	},
} as const satisfies Record<(typeof VERCEL_DRAINS)[number]["key"], unknown>

/** Vercel samples only logs and traces. */
const SAMPLED = new Set<string>(["logs", "traces"])

const cell = <B extends { attr: (name: "role", value: string) => B }>(builder: B) =>
	builder.attr("role", "cell")

/** The six drains: what each carries, what it powers, its sampling and its state on Vercel. */
export const ReceivesSection = (h: H, props: Props, status: Status) =>
	Section(
		h,
		{
			title: "What Maple receives",
			hint: "Each signal is a drain on your Vercel team. Vercel bills drained data on Pro and Enterprise.",
			action: ConfigureButton(h, props, "Configure"),
		},
		DataTable(
			h,
			{ ariaLabel: "Vercel drains", isTable: true },
			[
				ColumnHead(h, { label: "Signal", width: "min-w-0 flex-1", isTable: true }),
				ColumnHead(h, { label: "Powers", width: "w-56", hidden: "max-md:hidden", isTable: true }),
				ColumnHead(h, { label: "Sampling", width: "w-20", align: "right", isTable: true }),
				ColumnHead(h, { label: "State", width: "w-40", align: "right", isTable: true }),
			],
			Arr.map(VERCEL_DRAINS, ({ flag, key }) => {
				const signal = SIGNALS[key]
				const state = drainState(status[flag], status.drains[key])
				return HStack(h, { gap: "4", className: stripClass("row") })
					.key(key)
					.attr("role", "row")
					.children(
						cell(
							HStack(h, {
								gap: "2.5",
								align: "start",
								shrink: true,
								className: "min-w-0 flex-1",
							}),
						).children(
							StatusDot(h, { tone: state.tone, className: "mt-1.5" }),
							VStack(h, { gap: "1", shrink: true }).children(
								Typography(h, { size: "sm", weight: "medium", mono: true }).children(
									signal.title,
								),
								Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
									signal.carries,
								),
							),
						),
						cell(
							Typography(h, {
								size: "xs",
								tone: "muted",
								className: "w-56 shrink-0 max-md:hidden",
							}),
						).children(signal.powers),
						cell(
							Typography(h, {
								size: "xs",
								numeric: true,
								className: "w-20 shrink-0 text-right",
							}),
						).children(
							SAMPLED.has(key) && status[flag]
								? `${Math.round(status.samplingRate * 100)}%`
								: "—",
						),
						Typography(h, {
							size: "xs",
							tone: TONE_TEXT[state.tone],
							truncate: true,
							className: "w-40 shrink-0 text-right",
						})
							.attrs({ title: state.label, role: "cell" })
							.children(state.label),
					)
			}),
		),
	)

/** A forwarded project's tick: read-only, the scope is edited in the configure dialog. */
const ForwardedCheck = (h: H, isChecked: boolean) =>
	HStack(h, { as: "span", justify: "center", className: choiceCheckClass(isChecked) })
		.attr("aria-hidden", "true")
		.children(isChecked && Icon(h, "CheckIcon", { size: 12 }))

const ProjectRow = (h: H, props: Props, project: VercelProjectStatus, nowMs: number) => {
	const deployment = project.productionDeployment
	return HStack(h, { as: "li", gap: "3", className: "px-4 py-2.5" })
		.key(project.id)
		.children(
			ForwardedCheck(h, project.forwarded),
			HStack(h, { gap: "2", grow: true, shrink: true }).children(
				project.forwarded
					? TextLink(h, {
							href: hrefOf(AppRoute.InfraVercelProject({ projectId: project.id, search: {} })),
							tone: "inherit",
							isMono: true,
							className: "min-w-0 truncate",
						}).children(project.name)
					: Typography(h, { mono: true, tone: "muted", truncate: true }).children(project.name),
				project.framework !== null &&
					Badge(h, { variant: "meta", size: "xs" }).children(project.framework),
			),
			Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children(
				project.forwarded ? "forwarded" : "not forwarded",
			),
			h.span.class("w-24 shrink-0 text-right").children(
				deployment === null
					? Typography(h, { size: "xs", tone: "muted" })
							.attr("title", "No production deploy")
							.children("—")
					: RelativeTime(h, {
							value: deployment.createdAt,
							nowMs,
							timeZone: props.timeZone,
							variant: "short",
							prefix: "deployed",
							className: "text-xs text-muted-foreground",
						}),
			),
		)
}

const PROJECT_ORDER = Order.combineAll([
	Order.mapInput(Order.flip(Order.Boolean), (project: VercelProjectStatus) => project.forwarded),
	Order.make((a: VercelProjectStatus, b: VercelProjectStatus) => Str.localeCompare(b.name)(a.name)),
])

/** Every team project, forwarded first; the scope is read-only here and edited in the dialog. */
export const ProjectsSection = (h: H, props: Props, status: Status, nowMs: number) => {
	const projects = Arr.sort(status.projects, PROJECT_ORDER)
	const forwarded = Arr.filter(status.projects, (project) => project.forwarded).length
	return Section(
		h,
		{
			title: "Projects",
			hint: "New projects on the team are included automatically when the scope is All.",
			action: HStack(h, { gap: "2" }).children(
				Badge(h, { variant: "outline" }).children(
					status.projectScope === "all"
						? "All projects"
						: `Selected · ${forwarded} of ${status.projects.length}`,
				),
				ConfigureButton(h, props, "Edit scope"),
			),
		},
		Panel(h).children(
			projects.length === 0
				? EmptyMessage(h, { className: "py-8" }).children(
						"Projects appear after the first sync, within a few minutes",
					)
				: DividedList(h, { as: "ul", bordered: false })
						.attr("aria-label", "Vercel projects")
						.children(...Arr.map(projects, (project) => ProjectRow(h, props, project, nowMs))),
		),
	)
}

/** The saved token: where it is scoped, whether Vercel still accepts it, and the actions that end it. */
export const AccessSection = (h: H, props: Props, status: Status, nowMs: number) =>
	VStack(h, { as: "section", gap: "3" }).children(
		SectionHeading(h, { title: "Access" }),
		Panel(h, { padded: true }).children(
			HStack(h, { gap: "3", wrap: true }).children(
				Icon(h, "KeyIcon", { size: 16, className: "shrink-0 text-muted-foreground" }),
				VStack(h, { gap: "0.5", grow: true, shrink: true }).children(
					Typography(h, { size: "sm", weight: "medium" }).children(
						"Vercel access token",
						...(status.team === null
							? []
							: [
									" · scoped to ",
									Typography(h, { tone: "foreground", mono: true }).children(
										status.team.slug,
									),
								]),
					),
					Typography(h, { size: "xs", tone: status.authFailed ? "error" : "muted" }).children(
						"Encrypted at rest · ",
						status.authFailed
							? "rejected by Vercel"
							: status.lastSuccessAt === null
								? "not used yet"
								: RelativeTime(h, {
										value: status.lastSuccessAt,
										nowMs,
										timeZone: props.timeZone,
										prefix: "last accepted by Vercel",
									}),
					),
				),
				HStack(h, { gap: "2" }).children(
					Manage(h, props, (isDisabled) =>
						onClickUnless(
							Button(h, { size: "sm", variant: "outline", isDisabled }, ["Replace token"]),
							isDisabled,
							Msg.ClickedConfigure({ target: "token" }),
						),
					),
					Manage(h, props, (isDisabled) =>
						onClickUnless(
							Button(
								h,
								{
									size: "sm",
									variant: "destructive-outline",
									isLoading: props.disconnect.isPending,
									isDisabled,
								},
								["Disconnect"],
							),
							isDisabled,
							Msg.ClickedDisconnect(),
						),
					),
				),
			),
		),
	)
