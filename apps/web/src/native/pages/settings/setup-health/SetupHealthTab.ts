// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Setup health tab: the instrumentation and setup audit, its findings most severe first, and what passes. */
import { Query, UiSchema, type View } from "@effect/ui"
import { Command } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { V2SetupAudit, type V2SetupAuditCheck } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import { TONE_FILL, TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { DividedList } from "@maple/views/kit/Rule"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/ui/icon"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { docsUrl } from "../../../../page/kit/docs"
import {
	type HealthSegment,
	healthSegments,
	orderFindings,
	resolvedChecks,
	type SetupHealthAction,
	setupHealthAction,
} from "../../../../page/settings/setup-health/derive"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { AffectedChips } from "../../../kit/AffectedChips"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"

/** Re-run: the audit is a dozen warehouse reads, so only Re-run repeats it. */
export const SetupAuditTag = Query.Tag("setupAudit")

export class ReadSetupAudit extends Query.Service<ReadSetupAudit>()("maple/ReadSetupAudit", {
	args: { orgId: Schema.String },
	success: V2SetupAudit,
	error: LoadFailure,
	staleTime: "Infinity",
	tags: [SetupAuditTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () => Effect.mapError(client.instrumentationAudit.retrieve(), toLoadFailure),
		),
	)
}

export class RerunSetupAudit extends Command.Service<RerunSetupAudit>()("setupHealth/Rerun", {
	invalidates: () => [SetupAuditTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const SetupHealthTabProps = Schema.Struct({
	orgId: Schema.String,
	nowMs: Schema.Number,
	timeZone: Schema.String,
})
export type SetupHealthTabProps = typeof SetupHealthTabProps.Type

export const SetupHealthTabModel = Schema.Struct({ isPassingOpen: Schema.Boolean })
export type SetupHealthTabModel = typeof SetupHealthTabModel.Type

export const SetupHealthTabMessage = UiSchema.TaggedEnum({
	ClickedRerun: {},
	ClickedRetry: {},
	ToggledPassing: {},
})
export type SetupHealthTabMessage = typeof SetupHealthTabMessage.Type
const Msg = SetupHealthTabMessage

export const SETUP_HEALTH_DESCRIPTION =
	"Checks your instrumentation and workspace setup against what Maple needs."

type H = Html.H<SetupHealthTabMessage>
type Inputs = Readonly<{ nowMs: number; timeZone: string }>

const SEVERITY = {
	critical: { label: "Critical", icon: "CircleWarningIcon", text: TONE_TEXT.crit },
	warn: { label: "Warning", icon: "CircleWarningIcon", text: TONE_TEXT.warn },
	info: { label: "Info", icon: "CircleInfoIcon", text: TONE_TEXT.done },
} as const satisfies {
	readonly [Severity in V2SetupAuditCheck["severity"]]: { label: string; icon: IconName; text: string }
}

const SEGMENT = {
	critical: { fill: TONE_FILL.crit, legend: (n: number) => `${n} critical` },
	warn: { fill: TONE_FILL.warn, legend: (n: number) => countLabel(n, "warning") },
	info: { fill: TONE_FILL.done, legend: (n: number) => `${n} info` },
	pass: { fill: TONE_FILL.ok, legend: (n: number) => `${n} passing` },
	skip: { fill: TONE_FILL.neutral, legend: (n: number) => `${n} skipped` },
} as const satisfies {
	readonly [Segment in HealthSegment]: { fill: string; legend: (count: number) => string }
}

const CATEGORY_LABEL = {
	alerting: "Alerting",
	notifications: "Notifications",
	ingestion: "Ingestion",
	attributes: "Attributes",
	traces: "Traces",
	integrations: "Integrations",
	data_platform: "Data platform",
} as const satisfies { readonly [Category in V2SetupAuditCheck["category"]]: string }

const actionButton = (h: H, action: SetupHealthAction) =>
	action.kind === "docs"
		? LinkButton(
				h,
				{ variant: "outline", size: "sm", className: "shrink-0 gap-1.5", href: action.href },
				[action.label, Icon(h, "ExternalLinkIcon", { size: 14 })],
			).attrs({ target: "_blank", rel: "noopener noreferrer" })
		: LinkButton(
				h,
				{ variant: "outline", size: "sm", className: "shrink-0 gap-1.5", href: action.href },
				[action.label, Icon(h, "ArrowRightIcon", { size: 14 })],
			)

const findingRow = (h: H, check: V2SetupAuditCheck) => {
	const severity = SEVERITY[check.severity]
	const action = setupHealthAction(check)
	return h.li
		.class("flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start")
		.key(check.id)
		.children(
			HStack(h, { gap: "3", align: "start", shrink: true, grow: true }).children(
				Icon(h, severity.icon, { size: 16, className: cn("mt-0.5 shrink-0", severity.text) }).attr(
					"aria-label",
					severity.label,
				),
				VStack(h, { gap: "1.5", shrink: true }).children(
					HStack(h, { align: "center", wrap: true, className: "gap-x-2 gap-y-0.5" }).children(
						Typography(h, { size: "sm", weight: "medium" }).children(check.title),
						Typography(h, { size: "2xs", tone: "subtle" }).children(
							CATEGORY_LABEL[check.category],
						),
					),
					check.detail === null
						? []
						: [
								Typography(h, {
									size: "xs",
									tone: "muted",
									as: "p",
									className: "leading-relaxed",
								}).children(check.detail),
							],
					Typography(h, {
						size: "xs",
						tone: "subtle",
						as: "p",
						className: "leading-relaxed",
					}).children(check.fix_hint),
					...AffectedChips(h, check, { className: "pt-0.5" }),
				),
			),
			action === null ? [] : [h.div.class("pl-7 sm:pl-0").children(actionButton(h, action))],
		)
}

const summaryPanel = (h: H, audit: V2SetupAudit, isRefreshing: boolean, inputs: Inputs) => {
	const segments = healthSegments(audit.summary)
	return Panel(h, { className: "gap-3 p-4" }).children(
		HStack(h, { align: "center", wrap: true, className: "gap-x-3 gap-y-1" }).children(
			h.p
				.class("text-title font-medium")
				.children(
					String(audit.summary.pass),
					" of ",
					countLabel(audit.checks.length, "check"),
					" passing",
				),
			h.div.class("grow"),
			Typography(h, { size: "2xs", tone: "subtle" }).children(
				"Last run ",
				RelativeTime(h, {
					value: audit.generated_at,
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
				}),
			),
			RefreshButton(h, {
				variant: "ghost",
				label: "Re-run",
				isPending: isRefreshing,
				onRefresh: Msg.ClickedRerun(),
			}),
		),
		HStack(h, { gap: "0.5", align: "stretch", className: "h-1.5 w-full overflow-hidden rounded-full" })
			.attr("aria-hidden", "true")
			.children(
				Arr.map(segments, ({ segment, count }) =>
					h.div
						.class(cn("h-full", SEGMENT[segment].fill))
						.key(segment)
						.attr("style", styleText({ "flex-grow": String(count) })),
				),
			),
		HStack(h, { align: "center", wrap: true, as: "ul", className: "gap-x-4 gap-y-1" }).children(
			Arr.map(segments, ({ segment, count }) =>
				HStack(h, { gap: "1.5", align: "center", as: "li", className: "text-2xs" })
					.key(segment)
					.children(
						StatusDot(h, { tone: "custom", size: "lg", className: SEGMENT[segment].fill }),
						SEGMENT[segment].legend(count),
					),
			),
		),
	)
}

const noTelemetry = (h: H) =>
	Panel(h).children(
		Empty(h, "py-10").children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ServerIcon", { size: 16 })),
				EmptyTitle(h).children("No telemetry yet"),
				EmptyDescription(h).children(
					"Setup health runs once your first service reports in. Connect one from the Ingestion tab and come back.",
				),
			),
			EmptyActions(h).children(
				LinkButton(h, { variant: "outline", size: "sm", href: "/settings/ingestion" }, [
					"Go to Ingestion",
				]),
				DocsLink(h, docsUrl("quickstart")),
			),
		),
	)

const findings = (h: H, audit: V2SetupAudit) => {
	const rows = orderFindings(audit.checks)
	return SettingsSection(
		h,
		{
			id: "setup-health-findings-heading",
			title: "Needs attention",
			description: ["Most severe first. Each fix opens the exact place to change."],
			padded: false,
		},
		[
			rows.length === 0
				? VStack(h, { gap: "2", align: "center", className: "px-4 py-10 text-center" }).children(
						Icon(h, "CircleCheckIcon", { size: 20, className: TONE_TEXT.info }),
						Typography(h, { size: "sm", weight: "medium", as: "p" }).children(
							"Everything checks out",
						),
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							"Alerts can deliver, and your telemetry follows the conventions Maple reads.",
						),
					)
				: DividedList(h, { as: "ul", bordered: false }).children(
						Arr.map(rows, (check) => findingRow(h, check)),
					),
		],
	)
}

const passingDisclosure = (
	h: H,
	model: SetupHealthTabModel,
	checks: ReadonlyArray<V2SetupAuditCheck>,
): ReadonlyArray<View.Content<SetupHealthTabMessage>> => {
	const { checks: passing, label } = resolvedChecks(checks)
	if (passing.length === 0) return []
	return [
		Panel(h, { className: "overflow-hidden" }).children(
			CollapsibleView(
				h,
				{
					isOpen: model.isPassingOpen,
					onToggle: Msg.ToggledPassing(),
					panelId: "setup-health-passing",
					triggerClassName:
						"group hover:bg-surface-sunken active:bg-surface-sunken flex w-full items-center gap-3 px-4 py-3 text-left",
					trigger: [
						Icon(h, "ChevronRightIcon", {
							size: 14,
							className:
								"text-muted-foreground shrink-0 transition-transform group-data-panel-open:rotate-90",
						}),
						Icon(h, "CircleCheckIcon", { size: 16, className: cn("shrink-0", TONE_TEXT.info) }),
						Typography(h, { size: "sm", weight: "medium" }).children(label),
						Typography(h, { size: "xs", tone: "muted", className: "min-w-0 flex-1" }).children(
							"Checks are skipped only when telemetry could not be read",
						),
					],
				},
				[
					h.div.children(
						DividedList(h, { as: "ul", bordered: false, className: "border-t" }).children(
							Arr.map(passing, (check) =>
								HStack(h, { gap: "3", align: "start", as: "li", className: "px-4 py-2.5" })
									.key(check.id)
									.children(
										check.status === "pass"
											? Icon(h, "CircleCheckIcon", {
													size: 14,
													className: cn("shrink-0", TONE_TEXT.info),
												})
											: Icon(h, "CircleInfoIcon", {
													size: 14,
													className: "text-foreground-subtle shrink-0",
												}),
										VStack(h, { gap: "1.5", shrink: true, grow: true }).children(
											Typography(h, { size: "xs" }).children(check.title),
											check.detail === null || check.status === "skip"
												? []
												: [
														Typography(h, {
															size: "xs",
															tone: "muted",
															as: "p",
														}).children(check.detail),
													],
											...AffectedChips(h, check),
										),
										check.status === "skip"
											? [
													Badge(h, { variant: "secondary", size: "xs" }).children(
														"Skipped",
													),
												]
											: [],
										Typography(h, { size: "2xs", tone: "subtle" }).children(
											CATEGORY_LABEL[check.category],
										),
									),
							),
						),
					),
				],
			),
		),
	]
}

const report = (
	h: H,
	audit: V2SetupAudit,
	isRefreshing: boolean,
	inputs: Inputs,
): ReadonlyArray<View.Content<SetupHealthTabMessage>> => [
	summaryPanel(h, audit, isRefreshing, inputs),
	...(audit.telemetry_checks_available
		? []
		: [
				Alert(h, { variant: "warn", className: "px-4 text-xs leading-relaxed" }).children(
					Icon(h, "CircleWarningIcon"),
					AlertTitle(h).children("Telemetry checks skipped."),
					AlertDescription(h).children(
						"Your warehouse could not be queried, so only configuration was checked. The findings below still apply.",
					),
				),
			]),
]

const Loading = (h: H) =>
	VStack(h, { gap: "4" }).children(SkeletonBlock(h, { height: "24" }), SkeletonBlock(h, { height: "48" }))

export const SetupHealthTabDef = Html.component({
	name: "SetupHealthTab",
	props: SetupHealthTabProps,
	model: SetupHealthTabModel,
	message: SetupHealthTabMessage,
	queries: { audit: { query: ReadSetupAudit, args: ({ props }) => ({ orgId: props.orgId }) } },
})

type Impl = Parameters<typeof SetupHealthTabDef.make>[0]

const update: Impl["update"] = {
	// The report stays while the audit re-runs; Re-run spins meanwhile.
	ClickedRerun: ($) => ($.queries.audit.waiting ? $.model : $.run(RerunSetupAudit.make({}))),
	ClickedRetry: ($) => $.run(RerunSetupAudit.make({})),
	ToggledPassing: ($) => $.evolve({ isPassingOpen: !$.model.isPassingOpen }),
}

const view: Impl["view"] = (h, model) => {
	const result = h.queries.audit
	const audit = Option.getOrNull(AsyncResult.value(result))
	const inputs = { nowMs: h.props.nowMs, timeZone: h.props.timeZone }
	// A failed run says so at the top, even over the last report.
	const top = AsyncResult.isFailure(result)
		? [
				ErrorState(h, {
					failure: Option.getOrThrow(AsyncResult.error(result)),
					title: "Couldn't check setup health",
					onRetry: Msg.ClickedRetry(),
				}),
			]
		: audit === null
			? [Loading(h)]
			: audit.data_status === "no_data"
				? [noTelemetry(h)]
				: report(h, audit, result.waiting, inputs)
	return SettingsSections(h, [
		SettingsSection(
			h,
			{ id: "setup-health-heading", title: "Setup health", isLead: true, framed: false },
			top,
		),
		...(audit !== null && audit.data_status === "ok"
			? [findings(h, audit), ...passingDisclosure(h, model, audit.checks)]
			: []),
	])
}

const ENTRY: SetupHealthTabModel = { isPassingOpen: false }

export const SetupHealthTab = SetupHealthTabDef.make({ init: () => ENTRY, update, view })

export const seededSetupHealthTab = (seed: Partial<SetupHealthTabModel>) =>
	SetupHealthTabDef.make({ init: () => ({ ...ENTRY, ...seed }), update, view })

export const setupHealthTabLayers = [ReadSetupAudit.layer, RerunSetupAudit.layer] as const
