import { AWS_METRICS_OFF } from "@maple/domain/aws"
import type { IntegrationFeatureSignal, IntegrationFeatureSpec } from "@maple/domain/integration-features"
import type { V2AwsConnection, V2AwsIngest, V2AwsIntegration } from "@maple/domain/http/v2"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { sectionHeading } from "../../../kit/section-heading"
import type { Html, HtmlBuilder } from "foldkit/html"
import { heading } from "@maple/views/ui/heading"
import { textLink } from "@maple/views/ui/text-link"
import { AppRoute, hrefOf } from "../../../../route/index"
import { button, linkButton } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import type { IconName } from "@maple/views/ui/icons.generated"
import { skeletonBlock } from "@maple/views/ui/skeleton"
import { columnHead, dataTable, NUMERIC_CELL } from "../../../kit/data-table"
import { stripClass } from "@maple/views/ui/rule"
import { relativeTime } from "../../../kit/relative-time"
import {
	type FeatureControlRow,
	type FeatureRow,
	type FeatureSwitchRow,
	featureList,
} from "../../../kit/feature-list"
import {
	type AwsModuleInfo,
	AwsMessage,
	isMetricsPanelOpen,
	isSavingMetricsOf,
	isSelectionSaved,
	metricsErrorOf,
	metricStreamOf,
	moduleErrorOf,
	moduleStateOf,
	offeredModule,
	selectionOf,
	AWS_OPT_IN_MODULES,
	type AwsOptInModule,
} from "./aws"
import {
	AWS_CONDITION_LABEL,
	type AwsConnectionCondition,
	awsConditionOf,
	awsStreamOf,
} from "../../../integrations/derive"
import { Message } from "../../../integrations/message"
import { manageLock, type Model } from "../../../integrations/model"
import { dataPicker } from "./view-aws-choose"
import { CLOUDSHELL_URL, fileBlock, methodSelect, SMALL, setupBody, toHub } from "./view-aws-setup"
import { disconnectConfirm } from "../../../integrations/view-disconnect"
import { connectedIntegrationCard, integrationStatusCard } from "../../../integrations/view-integration-card"
import { externalLink } from "../../gcp/integration/view-gcp-configure-parts"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { providerBrand } from "../../../kit/providers"

type H = HtmlBuilder<Message>

const BRAND = providerBrand("aws")

export const AWS_FLOW_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "aws" } }))

const COST_HREF = hrefOf(AppRoute.Cost({ search: {} }))

interface ModuleCopy {
	readonly signal: IntegrationFeatureSignal
	/** The role allows it, the stack is not deployed yet. */
	readonly waiting: string
	/** Asked for on a deployed role that does not grant it yet. */
	readonly needsUpdate: string
	readonly open: Readonly<{ href: string; label: string }>
}

/** How each opt-in module reads on a connection card; a module with no copy here is a type error. */
const MODULE_COPY = {
	cost: {
		signal: "metrics",
		waiting: "Maple starts reading this account's cost once the stack is deployed.",
		needsUpdate:
			"The role does not allow cost reads yet. Update the stack to add read-only billing access.",
		open: { href: COST_HREF, label: "Open Cost" },
	},
	audit: {
		signal: "events",
		waiting: "Maple starts reading CloudTrail once the stack is deployed.",
		needsUpdate: "The role does not allow CloudTrail reads yet. Update the stack to add them.",
		open: {
			href: hrefOf(AppRoute.SecurityAuditLog({ search: { provider: "aws" } })),
			label: "Open audit log",
		},
	},
	security: {
		signal: "events",
		waiting: "Maple starts reading this account's security findings once the stack is deployed.",
		needsUpdate:
			"The role does not allow security reads yet. Update the stack to add read-only security access.",
		open: { href: hrefOf(AppRoute.SecurityCloud({ search: {} })), label: "Open cloud findings" },
	},
} as const satisfies Record<AwsOptInModule, ModuleCopy>

const CONDITION_VARIANT = {
	setup: "muted",
	failing: "crit",
	"not-receiving": "crit",
	outdated: "warn",
	"metrics-off": "warn",
	stopped: "warn",
	waiting: "muted",
	receiving: "ok",
} satisfies Record<AwsConnectionCondition, "ok" | "warn" | "crit" | "muted">

/** Edit data: the regions and services to stream, saved with the stack's script reopened. */
const editDataPanel = (h: H, model: Model, connection: V2AwsConnection): Html => {
	const card = model.awsCard
	const selection = selectionOf(connection, card.metrics)
	return h.form(
		[
			h.Class("flex w-full flex-col gap-4 rounded-md border bg-surface-faint p-3"),
			h.OnSubmit(toHub(AwsMessage.SubmittedAwsMetrics({ id: connection.id }))),
		],
		[
			...dataPicker(h, model, connection),
			...(metricsErrorOf(card.metrics, connection.id) === null
				? []
				: [
						typography(
							h,
							{ size: "xs", tone: "destructive", as: "p", attributes: [h.Role("alert")] },
							[metricsErrorOf(card.metrics, connection.id) ?? ""],
						),
					]),
			hstack(h, { gap: "2", align: "stretch", wrap: true }, [
				button(
					h,
					{
						size: "sm",
						type: "submit",
						isDisabled:
							Option.isNone(metricStreamOf(selection)) ||
							isSelectionSaved(connection, selection),
						isLoading: isSavingMetricsOf(card.metrics, connection.id),
					},
					["Save changes"],
				),
				button(
					h,
					{
						size: "sm",
						variant: "outline",
						isDisabled: isSavingMetricsOf(card.metrics, connection.id),
						attributes: [h.OnClick(toHub(AwsMessage.ClickedAwsMetricsCancel()))],
					},
					["Cancel"],
				),
			]),
		],
	)
}

export const roleName = (connection: V2AwsConnection) =>
	Str.split("/")(connection.role_arn).at(-1) ?? connection.role_arn

type StepState = "done" | "current" | "warn" | "crit" | "todo"

interface Step {
	readonly title: string
	readonly state: StepState
	readonly detail: ReadonlyArray<Html | string>
	readonly extra?: ReadonlyArray<Html>
}

const STEP_GLYPH = {
	done: { icon: "CircleCheckIcon", className: "text-severity-info" },
	current: { icon: "ClockIcon", className: "text-muted-foreground" },
	warn: { icon: "CircleWarningIcon", className: "text-severity-warn" },
	crit: { icon: "CircleXmarkIcon", className: "text-severity-error" },
} satisfies Record<Exclude<StepState, "todo">, { icon: IconName; className: string }>

const STEP_LABEL = {
	done: "Done",
	current: "In progress",
	warn: "Needs a look",
	crit: "Failing",
	todo: "Not yet",
} satisfies Record<StepState, string>

const stepGlyph = (h: H, state: StepState): Html =>
	state === "todo"
		? // Not reached yet: an empty ring where the others carry a mark.
			h.span(
				[
					h.Class(
						"m-px block size-3.5 shrink-0 rounded-full border border-dashed border-muted-foreground",
					),
					h.AriaHidden(true),
				],
				[],
			)
		: icon(h, STEP_GLYPH[state].icon, {
				size: 16,
				className: cn("shrink-0", STEP_GLYPH[state].className),
			})

const stepList = (h: H, steps: ReadonlyArray<Step>): Html =>
	h.ol(
		[h.Class("flex w-full flex-col gap-2.5"), h.AriaLabel("Connection status")],
		Arr.map(steps, (step) =>
			hstack(
				h,
				{
					gap: "2.5",
					align: "stretch",
					as: "li",
					attributes: [h.DataAttribute("step-state", step.state)],
				},
				[
					h.span([h.Class("mt-0.5")], [stepGlyph(h, step.state)]),
					vstack(h, { gap: "1", shrink: true, grow: true }, [
						h.p(
							[
								h.Class(
									cn(
										"text-sm",
										step.state === "todo" ? "text-muted-foreground" : "font-medium",
									),
								),
							],
							[step.title, h.span([h.Class("sr-only")], [`: ${STEP_LABEL[step.state]}`])],
						),
						...(step.detail.length === 0
							? []
							: [
									h.p(
										[
											h.Class(
												cn(
													"text-xs [overflow-wrap:anywhere]",
													step.state === "crit"
														? "text-severity-error"
														: "text-muted-foreground",
												),
											),
											...(step.state === "crit" ? [h.Role("alert")] : []),
										],
										step.detail,
									),
								]),
						...(step.extra ?? []),
					]),
				],
			),
		),
	)

const roleStep = (h: H, model: Model, connection: V2AwsConnection, timeZone: string): Step => {
	const checked =
		connection.last_checked_at === null
			? []
			: [
					" · ",
					relativeTime(h, {
						value: connection.last_checked_at,
						nowMs: model.nowMs,
						timeZone,
						prefix: "checked",
					}),
				]
	if (connection.verified_at === null) {
		return {
			title: "Deploy the role",
			state: "current",
			detail: [
				connection.last_check_error ??
					`Run the setup script in AWS CloudShell, signed in to account ${connection.account_id}.`,
				...checked,
			],
		}
	}
	if (connection.last_check_error !== null) {
		return { title: "Role", state: "crit", detail: [connection.last_check_error, ...checked] }
	}
	if (connection.setup_outdated) {
		return {
			title: "Role",
			state: "warn",
			detail: [
				"The deployed stack is older than this connection's setup. Deploy it again.",
				...checked,
			],
		}
	}
	return { title: "Role", state: "done", detail: [`Maple assumes ${roleName(connection)}`, ...checked] }
}

const streamStep = (connection: V2AwsConnection): Step => {
	const stream = connection.metric_stream
	if (stream !== null) {
		const scope = `${Arr.join(stream.regions, ", ")} · ${countLabel(stream.namespaces.length, "namespace")}`
		// Asked for is not deployed: the setup script deploys each region's stack with the role.
		return connection.verified_at === null
			? {
					title: "Metric stream",
					state: "todo",
					detail: [`${scope}. The setup script deploys it with the role.`],
				}
			: { title: "Metric stream", state: "done", detail: [`${scope}. Each region has its own stack.`] }
	}
	return {
		title: "Metric stream",
		state: connection.verified_at === null ? "todo" : "warn",
		detail: [`${AWS_METRICS_OFF}. Edit data picks the regions and services to stream.`],
	}
}

/** Where the stream's deliveries stand: the first one until it arrived, the latest one after. */
const deliveryStep = (h: H, model: Model, connection: V2AwsConnection, timeZone: string): Step => {
	const at = (value: number, prefix: string) =>
		relativeTime(h, { value, nowMs: model.nowMs, timeZone, prefix })
	const first = "First delivery"
	const latest = "Latest delivery"
	const stream = awsStreamOf(connection, model.nowMs)
	switch (stream._tag) {
		case "off":
			return { title: first, state: "todo", detail: [] }
		case "waiting":
			return connection.verified_at === null
				? {
						title: first,
						state: "todo",
						detail: ["Arrives a few minutes after the stack is deployed."],
					}
				: {
						title: first,
						state: "current",
						detail: [
							"Waiting. Metrics arrive a few minutes after the setup script deploys the stream. Run it again if you have not since turning the stream on.",
						],
					}
		case "undelivered":
			return {
				title: first,
				state: "crit",
				detail: [
					"Nothing has arrived since the stream was set up ",
					at(stream.since, ""),
					". Run the setup script again: it deploys the stream in each region.",
				],
			}
		case "refused":
			return stream.receivedAt === null
				? { title: first, state: "crit", detail: [stream.error] }
				: {
						title: latest,
						state: "crit",
						detail: [stream.error, " · ", at(stream.receivedAt, "last accepted")],
					}
		case "silent":
			return {
				title: latest,
				state: "warn",
				detail: [
					at(stream.receivedAt, ""),
					". CloudWatch stopped sending: check that each region's stack still exists, or run the setup script again.",
				],
			}
		case "delivering":
			return { title: latest, state: "done", detail: [at(stream.receivedAt, "")] }
	}
}

const INGEST_COLUMNS = ["Namespace", "Region", "Metrics", "Data points", "Resources", "Newest"] as const

const INGEST_COLUMN_HEADS = {
	Namespace: { label: "Namespace", width: "w-40" },
	Region: { label: "Region", width: "w-24" },
	Metrics: { label: "Metrics", width: "w-16", align: "right" },
	"Data points": { label: "Data points", width: "w-24", align: "right" },
	Resources: { label: "Resources", width: "min-w-0 flex-1" },
	Newest: { label: "Newest", width: "w-20" },
} as const satisfies Record<
	(typeof INGEST_COLUMNS)[number],
	{ label: string; width: string; align?: "right" }
>

/** What the stream stored in the last hour, by namespace and region; regions with nothing are named. */
const ingestBody = (
	h: H,
	model: Model,
	connection: V2AwsConnection,
	ingest: V2AwsIngest,
	timeZone: string,
): ReadonlyArray<Html> => {
	if (ingest.groups.length === 0) {
		return [h.p([h.Class(SMALL)], ["Nothing stored in the last hour."])]
	}
	const namespaces = new Set(Arr.map(ingest.groups, (group) => group.namespace)).size
	const silentRegions = Arr.filter(
		connection.metric_stream?.regions ?? [],
		(region) => !Arr.some(ingest.groups, (group) => group.region === region),
	)
	return [
		h.p(
			[h.Class(SMALL)],
			[
				`${formatNumber(ingest.data_points)} data points from ${countLabel(namespaces, "namespace")} in the last hour`,
				...(ingest.last_point_at === null
					? []
					: [
							" · ",
							relativeTime(h, {
								value: ingest.last_point_at,
								nowMs: model.nowMs,
								timeZone,
								prefix: "newest",
							}),
						]),
			],
		),
		dataTable(
			h,
			{ ariaLabel: "What Maple receives", className: "w-full", isTable: true },
			Arr.map(INGEST_COLUMNS, (column) =>
				columnHead(h, { ...INGEST_COLUMN_HEADS[column], isTable: true }),
			),
			Arr.map(ingest.groups, (group) =>
				hstack(
					h,
					{
						gap: "4",
						align: "start",
						className: typographyClass({ size: "xs", className: stripClass("row") }),
						attributes: [h.Key(`${group.namespace}:${group.region ?? ""}`), h.Role("row")],
					},
					[
						typography(
							h,
							{
								mono: true,
								truncate: true,
								className: "w-40 shrink-0",
								attributes: [h.Role("cell")],
							},
							[group.namespace],
						),
						typography(
							h,
							{
								tone: "muted",
								mono: true,
								truncate: true,
								className: "w-24 shrink-0",
								attributes: [h.Role("cell")],
							},
							[group.region ?? "unknown"],
						),
						h.span(
							[h.Class(cn(NUMERIC_CELL, "w-16 shrink-0")), h.Role("cell")],
							[formatNumber(group.metrics)],
						),
						h.span(
							[h.Class(cn(NUMERIC_CELL, "w-24 shrink-0")), h.Role("cell")],
							[formatNumber(group.data_points)],
						),
						h.span(
							[h.Class("min-w-0 flex-1 [overflow-wrap:anywhere]"), h.Role("cell")],
							[
								typography(h, { numeric: true }, [formatNumber(group.resources)]),
								typography(h, { tone: "muted" }, [
									` · ${Arr.join(group.sample_resources, ", ")}${group.resources > group.sample_resources.length ? ", ..." : ""}`,
								]),
							],
						),
						typography(
							h,
							{ tone: "muted", className: "w-20 shrink-0", attributes: [h.Role("cell")] },
							[
								relativeTime(h, {
									value: group.last_point_at,
									nowMs: model.nowMs,
									timeZone,
									variant: "short",
								}),
							],
						),
					],
				),
			),
		),
		...Arr.map(silentRegions, (region) =>
			typography(h, { size: "xs", tone: "warning", as: "p" }, [
				`Nothing from ${region} in the last hour. If its resources publish metrics, its stack may not be deployed: run the setup script again.`,
			]),
		),
	]
}

export const ingestPanel = (
	h: H,
	model: Model,
	connection: V2AwsConnection,
	timeZone: string,
): ReadonlyArray<Html> => {
	const slot = model.awsCard.ingest[connection.id]
	if (connection.metric_stream === null || connection.verified_at === null || slot === undefined) return []
	const body = (data: V2AwsIngest) => ingestBody(h, model, connection, data, timeZone)
	return [
		vstack(
			h,
			{
				gap: "2",
				as: "section",
				className: "w-full border-t pt-3",
				attributes: [h.AriaLabel("What Maple receives")],
			},
			[
				sectionHeading(h, { title: "What Maple receives", as: "h3" }),
				...AsyncData.match(slot.data, {
					onIdle: () => [skeletonBlock(h, { height: "16" })],
					onLoading: () => [skeletonBlock(h, { height: "16" })],
					onFailure: (failure) => [
						errorState(h, {
							failure,
							title: "Couldn't read what this account sends",
							onRetry: Message.ClickedRetryStatus({ name: "aws" }),
						}),
					],
					onStale: ({ data }) => body(data),
					onRefreshing: body,
					onSuccess: body,
				}),
			],
		),
	]
}

type ActionVariant = "default" | "outline" | "destructive-outline"

/** A connection's action; one that opens a panel reads pressed while the panel is open. */
const actionButton = (
	h: H,
	label: string,
	message: Message,
	extra: Readonly<{ isLoading?: boolean; isExpanded?: boolean; variant?: ActionVariant }> = {},
): Html =>
	button(
		h,
		{
			size: "sm",
			variant: extra.isExpanded === true ? "secondary" : (extra.variant ?? "outline"),
			isLoading: extra.isLoading,
			attributes: [
				h.OnClick(message),
				...(extra.isExpanded === undefined ? [] : [h.AriaExpanded(extra.isExpanded)]),
			],
		},
		[label],
	)

/** Opens the connection's setup (the stack's script), or closes it when it is the open one. */
const setupToggle = (
	h: H,
	model: Model,
	connection: V2AwsConnection,
	label: string,
	variant: ActionVariant = "outline",
): Html => {
	const isOpen = model.awsCard.setupId === connection.id
	return actionButton(
		h,
		label,
		isOpen
			? toHub(AwsMessage.ClickedAwsSetupClose())
			: toHub(AwsMessage.ClickedAwsSetup({ id: connection.id })),
		{ isExpanded: isOpen, variant },
	)
}

/** What the metric stream sends: the account's main data, picked by region and service, not a policy. */
export const METRICS_SPEC: IntegrationFeatureSpec = {
	id: "metrics",
	title: "Infrastructure metrics",
	summary:
		"CloudWatch metrics of the services you pick (ECS, EC2, RDS, Lambda, load balancers and more), streamed from each region you pick to the Infrastructure pages.",
	signal: "metrics",
	defaultEnabled: true,
	countsTowardIngest: true,
	apply: "setupUpdate",
}

/** The metric stream's scope in a few words, or Off. */
const streamScope = (connection: V2AwsConnection): string => {
	const stream = connection.metric_stream
	return stream === null
		? "Off"
		: `${countLabel(stream.regions.length, "region")} · ${countLabel(stream.namespaces.length, "service")}`
}

/** The metric stream as the first row: its scope, and on the card the Edit data panel it opens. */
const metricsFeature = (
	h: H,
	model: Model,
	connection: V2AwsConnection,
	place: "card" | "flow",
): FeatureControlRow => {
	if (place === "flow")
		return { spec: METRICS_SPEC, note: { _tag: "Info", text: "Picked on the next step" }, control: [] }
	const isEditing = isMetricsPanelOpen(model.awsCard.metrics, connection.id)
	return {
		spec: METRICS_SPEC,
		note: { _tag: "Info", text: streamScope(connection) },
		control:
			connection.verified_at === null
				? []
				: [
						actionButton(
							h,
							"Edit data",
							isEditing
								? toHub(AwsMessage.ClickedAwsMetricsCancel())
								: toHub(AwsMessage.ClickedAwsMetrics({ id: connection.id })),
							{ isExpanded: isEditing },
						),
					],
		children: isEditing ? [h.div([h.Class("mt-3")], [editDataPanel(h, model, connection)])] : [],
	}
}

/** A module as the feature list names it. Every module is a policy on the role: it takes a stack update. */
export const moduleSpec = (module: AwsOptInModule, info: AwsModuleInfo): IntegrationFeatureSpec => ({
	id: module,
	title: info.title,
	summary: info.summary,
	signal: MODULE_COPY[module].signal,
	defaultEnabled: false,
	countsTowardIngest: false,
	apply: "setupUpdate",
})

/** One module as a switch row: its state as a note, and the next step under it. */
const moduleFeature = (
	h: H,
	model: Model,
	connection: V2AwsConnection,
	module: AwsOptInModule,
	info: AwsModuleInfo,
): FeatureSwitchRow<Message> => {
	const copy = MODULE_COPY[module]
	const state = moduleStateOf(connection, module)
	const spec = moduleSpec(module, info)
	const next = (text: string, action: Html | null): ReadonlyArray<Html> => [
		hstack(h, { gap: "3", align: "center", justify: "between", wrap: true, className: "mt-2" }, [
			typography(h, { size: "xs", tone: "muted", as: "p" }, [text]),
			...(action === null ? [] : [action]),
		]),
	]
	const base = {
		spec,
		isChecked: state !== "off",
		isDisabled: model.awsCard.moduleSave._tag === "Saving",
		onToggle: toHub(AwsMessage.ToggledAwsModule({ id: connection.id, module })),
	}
	switch (state) {
		case "off":
			return base
		case "ungranted":
			// Before the first deploy the role step already asks for the stack.
			return connection.verified_at === null
				? {
						...base,
						note: { _tag: "Pending", text: "Waiting for the stack" },
						children: next(copy.waiting, null),
					}
				: {
						...base,
						note: { _tag: "Pending", text: "Needs a stack update" },
						children: next(
							copy.needsUpdate,
							setupToggle(h, model, connection, "Update the stack"),
						),
					}
		case "granted":
			return {
				...base,
				children: [
					typography(h, { size: "xs", tone: "muted", as: "p", className: "mt-1.5" }, [
						textLink(h, { href: copy.open.href }, [copy.open.label]),
					]),
				],
			}
	}
}

/**
 * Every module the org is offered, as one switch list, the same on the card and in the connect flow;
 * the error of a change that did not save under it, and the stack update when one is open.
 */
export const moduleList = (
	h: H,
	model: Model,
	status: V2AwsIntegration | null,
	connection: V2AwsConnection,
	place: "card" | "flow" = "card",
): ReadonlyArray<Html> => {
	const rows: ReadonlyArray<FeatureRow<Message>> = [
		metricsFeature(h, model, connection, place),
		...Arr.flatMap(AWS_OPT_IN_MODULES, (module) =>
			Option.match(offeredModule(status, module), {
				onNone: () => [],
				onSome: (info) => [moduleFeature(h, model, connection, module, info)],
			}),
		),
	]
	const error = Arr.findFirst(
		AWS_OPT_IN_MODULES,
		(module) => moduleErrorOf(model.awsCard.moduleSave, connection.id, module) !== null,
	).pipe(
		Option.flatMap((module) =>
			Option.fromNullOr(moduleErrorOf(model.awsCard.moduleSave, connection.id, module)),
		),
	)
	return [
		vstack(h, { gap: "2" }, [
			...(place === "card"
				? [heading(h, { level: 4, variant: "subsection" }, ["What Maple collects"])]
				: []),
			featureList(h, { idPrefix: `aws-${connection.id}`, rows, lockReason: manageLock(model) }),
			...Option.match(error, {
				onNone: () => [],
				onSome: (text) => [
					typography(
						h,
						{ size: "xs", tone: "destructive", as: "p", attributes: [h.Role("alert")] },
						[text],
					),
				],
			}),
		]),
	]
}

const connectionRow = (
	h: H,
	model: Model,
	status: V2AwsIntegration,
	connection: V2AwsConnection,
	timeZone: string,
): Html => {
	const condition = awsConditionOf(connection, model.nowMs)
	const isChecking = Arr.some(model.awsCard.checking, (entry) => entry.id === connection.id)
	const isOpen = model.awsCard.setupId === connection.id
	const action = (
		label: string,
		message: Message,
		extra: Readonly<{ isLoading?: boolean; isExpanded?: boolean; variant?: ActionVariant }> = {},
	) => actionButton(h, label, message, extra)
	return connectedIntegrationCard(h, model, {
		integration: null,
		brand: BRAND,
		title: connection.account_id,
		titleClassName: typographyClass({ mono: true }),
		badge: badge(h, { variant: CONDITION_VARIANT[condition] }, [AWS_CONDITION_LABEL[condition]]),
		summary: null,
		body: [
			stepList(h, [
				roleStep(h, model, connection, timeZone),
				streamStep(connection),
				deliveryStep(h, model, connection, timeZone),
			]),
			...ingestPanel(h, model, connection, timeZone),
			...moduleList(h, model, status, connection),
		],
		actions: hstack(h, { gap: "2", align: "stretch", wrap: true, className: "pt-1" }, [
			// The stack's script: it finishes a setup, which is the one thing to do then, and
			// updates an old one.
			connection.verified_at === null
				? setupToggle(h, model, connection, "Finish setup", "default")
				: setupToggle(h, model, connection, "Reconnect"),
			action("Sync now", toHub(AwsMessage.ClickedAwsCheck({ id: connection.id })), {
				isLoading: isChecking,
			}),
			// Apart from the routine actions: it ends the connection.
			h.span(
				[h.Class("ml-auto")],
				[
					action("Disconnect", toHub(AwsMessage.ClickedAwsDisconnect({ id: connection.id })), {
						variant: "destructive-outline",
					}),
				],
			),
		]),
		afterActions: isOpen ? [setupPanel(h, model, connection)] : [],
		contentGap: "gap-3",
	})
}

export const setupPanel = (h: H, model: Model, connection: V2AwsConnection): Html => {
	const waiting = connection.verified_at === null
	return vstack(h, { gap: "3", className: "mt-2 w-full rounded-md border bg-surface-faint p-3" }, [
		hstack(h, { gap: "2", wrap: true }, [
			heading(h, { level: 4, variant: "subsection" }, [
				waiting ? "Deploy the stack" : "Deploy the stack again",
			]),
			h.span([h.Class("ml-auto")], [methodSelect(h, model, "role")]),
		]),
		...setupBody(h, model, connection, "role"),
		h.p(
			[h.Class(SMALL)],
			[
				waiting
					? "Maple checks the connection every 10 seconds while this is open."
					: "After changing what Maple reads, deploy the stack again and sync.",
			],
		),
	])
}

/** Each stack a disconnect left in AWS, with the script that deletes it, until dismissed. */
const removedPanel = (h: H, model: Model, focusId: string | null): ReadonlyArray<Html> =>
	Arr.map(
		Arr.filter(model.awsCard.removed, (stack) => focusId === null || stack.connectionId === focusId),
		(stack) =>
			vstack(h, { gap: "3", className: "rounded-md border p-4" }, [
				hstack(h, { gap: "2", wrap: true }, [
					heading(h, { level: 4, variant: "subsection" }, [
						`Delete the stack in ${stack.accountId}`,
					]),
					h.span(
						[h.Class("ml-auto")],
						[
							button(
								h,
								{
									size: "sm",
									variant: "ghost",
									attributes: [
										h.OnClick(
											toHub(
												AwsMessage.DismissedAwsRemoved({
													connectionId: stack.connectionId,
												}),
											),
										),
									],
								},
								["Dismiss"],
							),
						],
					),
				]),
				h.p(
					[h.Class(SMALL)],
					[
						"Maple no longer assumes the role, but it exists until you delete its stack. Paste this into ",
						externalLink(h, CLOUDSHELL_URL, "AWS CloudShell"),
						".",
					],
				),
				fileBlock(h, model, `aws-cleanup-${stack.connectionId}`, "cleanup.sh", stack.cleanupScript),
			]),
	)

/** Mounted once: by the card on the integrations page, by the header on a source page. */
export const awsDisconnectDialog = (h: H, model: Model): Html => {
	const status = Option.getOrNull(AsyncData.getData(model.statuses.aws.data))
	const accountId = Option.getOrElse(
		Option.map(
			Arr.findFirst(status?.connections ?? [], (entry) => entry.id === model.awsCard.disconnect?.id),
			(connection) => connection.account_id,
		),
		() => "",
	)
	return disconnectConfirm(h, {
		provider: "aws",
		slotId: "aws-disconnect",
		model: model.awsCard.disconnectDialog,
		toParentMessage: (message) => toHub(AwsMessage.GotAwsDisconnectDialogMessage({ message })),
		subject: `AWS account ${accountId}`,
		isPending: model.awsCard.disconnect?._tag === "Disconnecting",
		onConfirm: toHub(AwsMessage.ConfirmedAwsDisconnect()),
	})
}

/** The connection a source page focuses on (`focusId`), or every connection. */
const connectedView = (
	h: H,
	model: Model,
	status: V2AwsIntegration,
	timeZone: string,
	focusId: string | null,
): Html => {
	const shown = Arr.filter(
		status.connections,
		(connection) => focusId === null || connection.id === focusId,
	)
	return vstack(h, { gap: "3" }, [
		...removedPanel(h, model, focusId),
		...Arr.map(shown, (connection) => connectionRow(h, model, status, connection, timeZone)),
		...(focusId !== null || !status.available
			? []
			: [
					h.div(
						[],
						[
							linkButton(h, { size: "sm", variant: "outline", href: AWS_FLOW_HREF }, [
								icon(h, "PlusIcon", { size: 14 }),
								"Add another account",
							]),
						],
					),
				]),
		...(focusId === null ? [awsDisconnectDialog(h, model)] : []),
	])
}

/** A source whose connection was removed: the way back is the connect flow. */
const reconnectLink = (h: H): Html =>
	h.p(
		[h.Class(SMALL)],
		[
			"This AWS account is no longer connected. ",
			h.a(
				[
					h.Href(AWS_FLOW_HREF),
					h.Class(typographyClass({ tone: "foreground", hoverUnderline: true })),
				],
				["Reconnect"],
			),
		],
	)

const byStatus = (
	h: H,
	model: Model,
	status: V2AwsIntegration,
	timeZone: string,
	focusId: string | null,
): Html =>
	Arr.some(status.connections, (connection) => focusId === null || connection.id === focusId)
		? connectedView(h, model, status, timeZone, focusId)
		: vstack(h, { gap: "3" }, [...removedPanel(h, model, focusId), reconnectLink(h)])

export const awsCard = (h: H, model: Model, timeZone: string, focusId: string | null): Html =>
	integrationStatusCard(h, model.statuses.aws, {
		name: "aws",
		failureTitle: "Couldn't load the AWS integration",
		render: (data) => byStatus(h, model, data, timeZone, focusId),
	})
