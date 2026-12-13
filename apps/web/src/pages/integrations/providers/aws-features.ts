// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What an AWS connection collects, as `view-aws`'s feature list and `view-aws-choose`: the metric
 * stream with its Edit data panel (regions and services), then each module the org is offered.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { IntegrationFeatureSignal } from "@maple/domain/integration-features"
import type { V2AwsConnection, V2AwsIntegration } from "@maple/domain/http/v2"
import { AWS_METRIC_NAMESPACES, type AwsConnectionId } from "@maple/primitives"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { Heading } from "@maple/views/kit/Heading"
import { Label } from "@maple/views/kit/Label"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, String as Str } from "effect"
import {
	AWS_OPT_IN_MODULES,
	type AwsModuleInfo,
	type AwsOptInModule,
	isMetricsPanelOpen,
	isSavingMetricsOf,
	isSelectionSaved,
	metricsErrorOf,
	metricStreamOf,
	moduleErrorOf,
	moduleStateOf,
	offeredModule,
	selectionOf,
} from "../../infra-integrations/model/aws/integration/aws"
import { NAMESPACE_LABEL } from "../../infra-integrations/model/aws/integration/view-aws-choose"
import { METRICS_SPEC, moduleSpec } from "../../infra-integrations/model/aws/integration/view-aws"
import { AppRoute, hrefOf } from "../../../route/index"
import {
	type FeatureControlRow,
	FeatureList,
	type FeatureRow,
	type FeatureSwitchRow,
} from "../../../kit/FeatureList"
import { type AwsCardModel, AwsCardMessage as Msg } from "./aws-model"

type Content<M> = View.Content<M>
type H = Html.H<Msg>

/** Commercial regions with a metric stream; a region picked elsewhere is listed too. */
const REGIONS: ReadonlyArray<Readonly<{ code: string; location: string }>> = [
	{ code: "us-east-1", location: "N. Virginia" },
	{ code: "us-east-2", location: "Ohio" },
	{ code: "us-west-1", location: "N. California" },
	{ code: "us-west-2", location: "Oregon" },
	{ code: "ca-central-1", location: "Canada" },
	{ code: "sa-east-1", location: "Sao Paulo" },
	{ code: "eu-west-1", location: "Ireland" },
	{ code: "eu-west-2", location: "London" },
	{ code: "eu-west-3", location: "Paris" },
	{ code: "eu-central-1", location: "Frankfurt" },
	{ code: "eu-north-1", location: "Stockholm" },
	{ code: "eu-south-1", location: "Milan" },
	{ code: "ap-south-1", location: "Mumbai" },
	{ code: "ap-southeast-1", location: "Singapore" },
	{ code: "ap-southeast-2", location: "Sydney" },
	{ code: "ap-northeast-1", location: "Tokyo" },
	{ code: "ap-northeast-2", location: "Seoul" },
	{ code: "ap-northeast-3", location: "Osaka" },
	{ code: "ap-east-1", location: "Hong Kong" },
	{ code: "me-south-1", location: "Bahrain" },
	{ code: "af-south-1", location: "Cape Town" },
]

type Selection = ReturnType<typeof selectionOf>

const regionList = (h: H, connection: V2AwsConnection, selection: Selection) => {
	const extra = Arr.map(
		Arr.filter(selection.regions, (code) => !Arr.some(REGIONS, (region) => region.code === code)),
		(code) => ({ code, location: "" }),
	)
	return h.ul
		.attrs({
			class: "grid grid-cols-1 gap-x-6 @2xl/page:grid-cols-2 @3xl/page:grid-cols-3",
			"aria-label": "Regions",
		})
		.children(
			...Arr.map([...REGIONS, ...extra], (region) => {
				const inputId = `aws-region-${region.code}`
				return h.li.class("border-b border-border-subtle").children(
					Label(h, {
						className: "flex cursor-pointer gap-3 py-2 text-sm font-normal sm:text-sm",
					}).children(
						...Checkbox(h, {
							id: `${inputId}-root`,
							inputId,
							isChecked: selection.regions.includes(region.code),
							onToggle: Msg.ToggledRegion({ id: connection.id, region: region.code }),
							ariaLabel:
								region.location === "" ? region.code : `${region.code}, ${region.location}`,
						}),
						Typography(h, { mono: true }).children(region.code),
						h.span.class("ml-auto text-xs text-muted-foreground").children(region.location),
					),
				)
			}),
		)
}

const serviceGrid = (h: H, connection: V2AwsConnection, selection: Selection) =>
	h.ul
		.attrs({
			class: "grid grid-cols-1 gap-2 @2xl/page:grid-cols-2 @5xl/page:grid-cols-3",
			"aria-label": "Services",
		})
		.children(
			...Arr.map(AWS_METRIC_NAMESPACES, (namespace) => {
				const isPicked = selection.namespaces.includes(namespace)
				const id = `aws-namespace-${Str.toLowerCase(Str.replace("/", "-")(namespace))}`
				return h.li
					.class(
						cn(
							"flex items-center justify-between gap-3 rounded-md border border-border p-3",
							!isPicked && "text-muted-foreground",
						),
					)
					.children(
						VStack(h, { gap: "0.5", shrink: true }).children(
							Typography(h, { size: "sm" })
								.attr("id", `${id}-label`)
								.children(NAMESPACE_LABEL[namespace]),
							Typography(h, { size: "xs", tone: "muted", mono: true }).children(namespace),
						),
						...SwitchControl(h, {
							id,
							inputId: `${id}-input`,
							isChecked: isPicked,
							labelledBy: `${id}-label`,
							onToggle: Msg.ToggledNamespace({ id: connection.id, namespace }),
						}),
					)
			}),
		)

const pickerSection = (h: H, label: string, title: string, hint: string, body: Content<Msg>) =>
	VStack(h, { gap: "3", as: "section" })
		.attr("aria-label", label)
		.children(
			VStack(h, { gap: "1" }).children(
				Heading(h, { level: 3, variant: "subsection" }).children(title),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(hint),
			),
			body,
		)

/** The regions and services to stream, for Edit data and the connect flow's Choose data. */
export const DataPicker = (h: H, connection: V2AwsConnection, selection: Selection) => [
	pickerSection(
		h,
		"Regions to stream",
		"Regions",
		"Each region gets its own metric stream. Regions added in AWS later stay off.",
		regionList(h, connection, selection),
	),
	pickerSection(
		h,
		"Services to stream",
		"Services",
		"CloudWatch namespaces in the picked regions. Off means no metrics.",
		serviceGrid(h, connection, selection),
	),
]

/** Edit data: the regions and services to stream, saved with the stack's script reopened. */
const editDataPanel = (h: H, model: AwsCardModel, connection: V2AwsConnection) => {
	const selection = selectionOf(connection, model.metrics)
	const error = metricsErrorOf(model.metrics, connection.id)
	const isSaving = isSavingMetricsOf(model.metrics, connection.id)
	return h.form
		.class("flex w-full flex-col gap-4 rounded-md border bg-surface-faint p-3")
		.on("submit", Msg.SubmittedMetrics({ id: connection.id }))
		.children(
			...DataPicker(h, connection, selection),
			error === null
				? null
				: Typography(h, { size: "xs", tone: "destructive", as: "p" })
						.attr("role", "alert")
						.children(error),
			HStack(h, { gap: "2", align: "stretch", wrap: true }).children(
				Button(
					h,
					{
						size: "sm",
						type: "submit",
						isDisabled:
							Option.isNone(metricStreamOf(selection)) ||
							isSelectionSaved(connection, selection),
						isLoading: isSaving,
					},
					["Save changes"],
				),
				Button(h, { size: "sm", variant: "outline", isDisabled: isSaving }, ["Cancel"]).on(
					"click",
					Msg.ClickedMetricsCancel(),
				),
			),
		)
}

type ActionVariant = "default" | "outline" | "destructive-outline"

/** A connection's action; one that opens a panel reads pressed while the panel is open. */
export const ActionButton = (
	h: H,
	label: string,
	message: Msg,
	extra: Readonly<{ isLoading?: boolean; isExpanded?: boolean; variant?: ActionVariant }> = {},
) =>
	Button(
		h,
		{
			size: "sm",
			variant: extra.isExpanded === true ? "secondary" : (extra.variant ?? "outline"),
			isLoading: extra.isLoading,
		},
		[label],
	)
		.attr(
			"aria-expanded",
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(extra.isExpanded), (isExpanded) =>
					isExpanded ? "true" : "false",
				),
			),
		)
		.on("click", message)

/** Opens the connection's setup (the stack's script), or closes it when it is the open one. */
export const SetupToggle = (
	h: H,
	setupId: AwsConnectionId | null,
	connection: V2AwsConnection,
	label: string,
	variant: ActionVariant = "outline",
) => {
	const isOpen = setupId === connection.id
	return ActionButton(
		h,
		label,
		isOpen ? Msg.ClickedSetupClose() : Msg.ClickedSetup({ id: connection.id }),
		{
			isExpanded: isOpen,
			variant,
		},
	)
}

/** The metric stream's scope in a few words, or Off. */
const streamScope = (connection: V2AwsConnection): string => {
	const stream = connection.metric_stream
	return stream === null
		? "Off"
		: `${countLabel(stream.regions.length, "region")} · ${countLabel(stream.namespaces.length, "service")}`
}

/** The metric stream's row; in the connect flow it is picked on the next step. */
export const metricsFeature = (
	h: H,
	model: AwsCardModel,
	connection: V2AwsConnection,
	place: "card" | "flow" = "card",
): FeatureControlRow<Msg> => {
	if (place === "flow")
		return { spec: METRICS_SPEC, note: { _tag: "Info", text: "Picked on the next step" }, control: [] }
	const isEditing = isMetricsPanelOpen(model.metrics, connection.id)
	return {
		spec: METRICS_SPEC,
		note: { _tag: "Info", text: streamScope(connection) },
		control:
			connection.verified_at === null
				? []
				: [
						ActionButton(
							h,
							"Edit data",
							isEditing
								? Msg.ClickedMetricsCancel()
								: Msg.ClickedMetrics({ id: connection.id }),
							{ isExpanded: isEditing },
						),
					],
		children: isEditing ? [h.div.class("mt-3").children(editDataPanel(h, model, connection))] : [],
	}
}

const MODULE_COPY = {
	cost: {
		signal: "metrics",
		waiting: "Maple starts reading this account's cost once the stack is deployed.",
		needsUpdate:
			"The role does not allow cost reads yet. Update the stack to add read-only billing access.",
		open: { href: hrefOf(AppRoute.Cost({ search: {} })), label: "Open Cost" },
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
} as const satisfies Record<
	AwsOptInModule,
	Readonly<{
		signal: IntegrationFeatureSignal
		waiting: string
		needsUpdate: string
		open: { href: string; label: string }
	}>
>

const moduleFeature = (
	h: H,
	model: AwsCardModel,
	connection: V2AwsConnection,
	module: AwsOptInModule,
	info: AwsModuleInfo,
): FeatureSwitchRow<Msg> => {
	const copy = MODULE_COPY[module]
	const state = moduleStateOf(connection, module)
	const next = (text: string, action: Content<Msg> | null) => [
		HStack(h, { gap: "3", align: "center", justify: "between", wrap: true, className: "mt-2" }).children(
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text),
			action,
		),
	]
	const base = {
		spec: moduleSpec(module, info),
		isChecked: state !== "off",
		isDisabled: model.moduleSave._tag === "Saving",
		onToggle: Msg.ToggledModule({ id: connection.id, module }),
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
							SetupToggle(h, model.setupId, connection, "Update the stack"),
						),
					}
		case "granted":
			return {
				...base,
				children: [
					Typography(h, { size: "xs", tone: "muted", as: "p", className: "mt-1.5" }).children(
						TextLink(h, { href: copy.open.href }).children(copy.open.label),
					),
				],
			}
	}
}

/** The metric stream, then every module the org is offered, as one switch list; a refused change under it. */
export const ModuleList = (
	h: H,
	model: AwsCardModel,
	status: V2AwsIntegration,
	connection: V2AwsConnection,
	lockReason: string | undefined,
	place: "card" | "flow" = "card",
) => {
	const rows: ReadonlyArray<FeatureRow<Msg>> = [
		metricsFeature(h, model, connection, place),
		...Arr.flatMap(AWS_OPT_IN_MODULES, (module) =>
			Option.match(offeredModule(status, module), {
				onNone: () => [],
				onSome: (info) => [moduleFeature(h, model, connection, module, info)],
			}),
		),
	]
	const error = Arr.findFirst(AWS_OPT_IN_MODULES, (module) =>
		Option.fromNullOr(moduleErrorOf(model.moduleSave, connection.id, module)),
	)
	return VStack(h, { gap: "2" }).children(
		place === "card" && Heading(h, { level: 4, variant: "subsection" }).children("What Maple collects"),
		FeatureList(h, { idPrefix: `aws-${connection.id}`, rows, lockReason }),
		Option.match(error, {
			onNone: () => null,
			onSome: (text) =>
				Typography(h, { size: "xs", tone: "destructive", as: "p" })
					.attr("role", "alert")
					.children(text),
		}),
	)
}
