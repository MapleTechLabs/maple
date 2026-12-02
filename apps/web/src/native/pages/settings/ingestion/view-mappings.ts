// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2AttributeMapping, V2Recommendation } from "@maple/domain/http/v2"
import { formatNumber } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Button, type ButtonOptions, LinkButton } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyMessage,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton, SkeletonList, SkeletonSwitch } from "@maple/views/kit/Skeleton"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { docsUrl } from "../../../../page/kit/docs"
import { RECOMMENDATION_KIND_LABEL, RECOMMENDATION_STATUS_LABEL } from "../../../../page/kit/recommendations"
import { denialReason } from "../../../../page/kit/session-grants"
import { GatedControl } from "../../../kit/GatedControl"
import { SettingsSection } from "../../../kit/SettingsSection"
import { canManageMappings, failureOf, type IngestionCtx, IngestionTabMessage as Msg } from "./model"

type H = Html.H<Msg>

const KIND_TAG = {
	rename: { label: RECOMMENDATION_KIND_LABEL.rename, className: TONE_TEXT.info },
	"double-emission": { label: RECOMMENDATION_KIND_LABEL["double-emission"], className: TONE_TEXT.warn },
	naming: { label: RECOMMENDATION_KIND_LABEL.naming, className: TONE_TEXT.warn },
} as const
const STATUS_BADGE = {
	open: { label: RECOMMENDATION_STATUS_LABEL.open, variant: "secondary" },
	dismissed: { label: RECOMMENDATION_STATUS_LABEL.dismissed, variant: "secondary" },
	applied: { label: RECOMMENDATION_STATUS_LABEL.applied, variant: "ok" },
	resolved: { label: RECOMMENDATION_STATUS_LABEL.resolved, variant: "done" },
} as const

const code = (h: H, text: string) => InlineCode(h, { variant: "plain" }).children(text)
const strong = (h: H, text: string) => Typography(h, { tone: "foreground", weight: "medium" }).children(text)
const muted = (h: H, text: string) => Typography(h, { tone: "muted" }).children(text)

const sentence = (h: H, issue: V2Recommendation): ReadonlyArray<View.Content<Msg> | string> => {
	if (issue.kind === "double-emission")
		return [
			strong(h, "Standardize on"),
			" ",
			code(h, issue.canonical_key ?? ""),
			muted(h, "; spans also emit "),
			code(h, issue.source_key),
		]
	if (issue.kind === "naming")
		return [strong(h, "Rename non-conforming key"), " ", code(h, issue.source_key)]
	return [
		strong(h, "Rename"),
		" ",
		code(h, issue.source_key),
		" ",
		muted(h, "→"),
		" ",
		code(h, issue.canonical_key ?? ""),
	]
}

/** A button behind `permission`: it sends `message` only while enabled. */
const gatedButton = (
	h: H,
	ctx: IngestionCtx,
	permission: "recommendations:triage" | "attribute_mappings:manage",
	options: Omit<ButtonOptions, "isDisabled">,
	children: ReadonlyArray<View.Content<Msg> | string>,
	message: Msg,
) =>
	GatedControl(h, ctx.props, permission, (isDisabled) => {
		const button = Button(h, { ...options, isDisabled }, children)
		return isDisabled ? button : button.on("click", message)
	})

const recommendationActions = (h: H, ctx: IngestionCtx, issue: V2Recommendation) => {
	const isPending = ctx.model.pendingRecommendations.includes(issue.id)
	const status = STATUS_BADGE[issue.status]
	const href = `/recommendations/${encodeURIComponent(issue.id)}`
	if (issue.status === "dismissed")
		return [
			Badge(h, { variant: status.variant }).children(status.label),
			gatedButton(
				h,
				ctx,
				"recommendations:triage",
				{ variant: "outline", size: "sm", isLoading: isPending },
				[Icon(h, "ArrowRotateAnticlockwiseIcon"), "Reopen"],
				Msg.ClickedReopenRecommendation({ id: issue.id }),
			),
		]
	if (issue.status !== "open") return [Badge(h, { variant: status.variant }).children(status.label)]
	return [
		issue.kind === "rename"
			? gatedButton(
					h,
					ctx,
					"attribute_mappings:manage",
					{ size: "sm", isLoading: isPending },
					[Icon(h, "CheckIcon"), "Apply fix"],
					Msg.ClickedApplyRecommendation({ id: issue.id }),
				)
			: LinkButton(h, { variant: "outline", size: "sm", href }, [Icon(h, "CodeIcon"), "How to fix"]),
		gatedButton(
			h,
			ctx,
			"recommendations:triage",
			{
				variant: "ghost",
				size: "sm",
				className: typographyClass({ tone: "muted", hoverTone: "foreground" }),
				isLoading: isPending,
			},
			["Dismiss"],
			Msg.ClickedDismissRecommendation({ id: issue.id }),
		),
	]
}

const recommendationRow = (h: H, ctx: IngestionCtx, issue: V2Recommendation) => {
	const kind = KIND_TAG[issue.kind]
	return HStack(h, {
		gap: "3",
		align: "start",
		className: "hover:bg-surface-sunken active:bg-surface-sunken px-4 py-3",
	})
		.key(issue.id)
		.children(
			Eyebrow(h, { variant: "mono", className: cn("w-20 shrink-0 pt-0.5", kind.className) }, [
				kind.label,
			]),
			Spaced(h, { space: "1", fill: true }).children(
				TextLink(h, {
					href: `/recommendations/${encodeURIComponent(issue.id)}`,
					tone: "inherit",
					size: "sm",
					className: "block break-words underline-offset-4 decoration-muted-foreground/40",
				}).children(sentence(h, issue)),
				Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
					formatNumber(issue.usage_count),
					" spans in 24h ·",
					" ",
					issue.kind === "rename" ? "fixed at ingest, no code change" : "needs a code change",
				),
			),
			HStack(h, { gap: "1.5", className: "shrink-0" }).children(recommendationActions(h, ctx, issue)),
		)
}

const RECOMMENDATIONS_DESCRIPTION =
	"Deprecated or non-conforming attribute keys found on your spans in the last 24 hours."

export const recommendationsSection = (h: H, ctx: IngestionCtx): ReadonlyArray<View.Content<Msg>> => {
	const result = ctx.queries.recommendations
	const failure = failureOf(result)
	// `/recommendations` lands here, so a failed read still names the section rather than hiding it.
	if (failure !== null)
		return [
			SettingsSection(
				h,
				{
					id: "ingestion-recommendations-heading",
					title: "Recommendations",
					description: [RECOMMENDATIONS_DESCRIPTION],
					framed: false,
				},
				[ErrorState(h, { variant: "row", failure, title: "Couldn't check for recommendations" })],
			),
		]
	if (!AsyncResult.isSuccess(result)) return []
	const issues = result.value
	if (!Arr.some(issues, (issue) => issue.status === "open" || issue.status === "dismissed")) return []
	const open = Arr.filter(issues, (issue) => issue.status === "open")
	const closed = Arr.filter(issues, (issue) => issue.status !== "open")
	const tab = ctx.model.recommendationTab
	const rows = tab === "open" ? open : closed
	return [
		SettingsSection(
			h,
			{
				id: "ingestion-recommendations-heading",
				title: "Recommendations",
				description: [RECOMMENDATIONS_DESCRIPTION],
				padded: false,
				actions: SegmentedSelect(h, {
					size: "sm",
					ariaLabel: "Recommendation status",
					value: tab,
					onChange: (picked) => Msg.ClickedRecommendationTab({ tab: picked }),
					options: [
						{ value: "open", label: `Open · ${open.length}` },
						{ value: "closed", label: `Closed · ${closed.length}` },
					],
				}),
			},
			[
				rows.length === 0
					? EmptyMessage(h, { size: "sm", className: "flex flex-col items-center gap-2" }).children(
							h.p.children(
								tab === "open"
									? "No open recommendations. Your span attributes look healthy."
									: "Applied and dismissed recommendations show up here.",
							),
							tab === "open" && DocsLink(h, docsUrl("otelConventions")),
						)
					: h.div
							.class("divide-y")
							.children(Arr.map(rows, (issue) => recommendationRow(h, ctx, issue))),
			],
		),
	]
}

const OPERATION_BADGE = { copy: "info", move: "warn" } as const
const OPERATION_LABELS = { copy: "Copy", move: "Move" } as const
const APPLIES_TO = { span: "Span attributes", resource: "Resource attributes" } as const

const addMappingButton = (h: H, ctx: IngestionCtx) =>
	gatedButton(
		h,
		ctx,
		"attribute_mappings:manage",
		{ size: "sm" },
		[Icon(h, "PlusIcon").attr("data-icon", "inline-start"), "Add mapping"],
		Msg.ClickedAddMapping(),
	)

const mappingRow = (h: H, ctx: IngestionCtx, mapping: V2AttributeMapping) => {
	const menuId = `mapping-row-${mapping.id}`
	const lockedItem = canManageMappings(ctx.props)
		? {}
		: { isDisabled: true, tooltip: { content: [denialReason("attribute_mappings:manage")] } }
	return h.div
		.key(mapping.id)
		.class(
			cn(
				"hover:bg-surface-sunken active:bg-surface-sunken flex items-center gap-3 border-t px-4 py-2.5",
				!mapping.enabled && "text-muted-foreground",
			),
		)
		.children(
			TruncatedText(h, { text: mapping.name, className: "w-28 shrink-0 text-sm md:w-40" }),
			HStack(h, {
				gap: "1.5",
				align: "center",
				wrap: true,
				shrink: true,
				grow: true,
				className: "text-sm",
			}).children(
				Badge(h, { variant: OPERATION_BADGE[mapping.operation], size: "sm" }).children(
					OPERATION_LABELS[mapping.operation],
				),
				InlineCode(h, { variant: "plain", tone: "muted", className: "min-w-0 break-all" }).children(
					mapping.source_key,
				),
				Icon(h, "ArrowRightIcon", { size: 12, className: "text-muted-foreground shrink-0" }),
				InlineCode(h, {
					variant: "plain",
					tone: "foreground",
					className: "min-w-0 break-all",
				}).children(mapping.target_key),
			),
			h.span
				.class("text-muted-foreground hidden w-36 shrink-0 text-xs md:block")
				.children(APPLIES_TO[mapping.source_context]),
			HStack(h, { align: "center", className: "w-10 shrink-0" }).children(
				GatedControl(h, ctx.props, "attribute_mappings:manage", (isLocked) =>
					HStack(h, { inline: true, as: "span" }).children(
						SwitchControl(h, {
							id: `${menuId}-switch`,
							inputId: `${menuId}-switch-input`,
							isChecked: mapping.enabled,
							isDisabled: isLocked || ctx.model.pendingMappings.includes(mapping.id),
							ariaLabel: `${mapping.enabled ? "Turn off" : "Turn on"} ${mapping.name}`,
							onToggle: Msg.ToggledMapping({ id: mapping.id }),
						}),
					),
				),
			),
			HStack(h, { align: "stretch", justify: "end", className: "w-7 shrink-0" }).children(
				RowActionsMenu(h, {
					key: menuId,
					id: menuId,
					label: `Actions for ${mapping.name}`,
					entries: [
						{
							_tag: "Item",
							value: "edit",
							label: "Edit mapping",
							icon: "PencilIcon",
							...lockedItem,
						},
						{
							_tag: "Item",
							value: "delete",
							label: "Delete mapping",
							icon: "TrashIcon",
							variant: "destructive",
							...lockedItem,
						},
					],
					onEmit: (event) =>
						event._tag === "SelectedItem"
							? Msg.PickedMappingAction({ id: mapping.id, value: event.value })
							: undefined,
				}),
			),
		)
}

const mappingsTable = (h: H, ctx: IngestionCtx, mappings: ReadonlyArray<V2AttributeMapping>) =>
	h.div.children(
		HStack(h, { gap: "3", align: "center", className: "px-4 py-1.5" }).children(
			Eyebrow(h, { variant: "mono", className: "w-28 shrink-0 md:w-40", as: "div" }, ["Name"]),
			Eyebrow(h, { variant: "mono", className: "min-w-0 flex-1", as: "div" }, ["Rule"]),
			Eyebrow(h, { variant: "mono", className: "hidden w-36 shrink-0 md:block", as: "div" }, [
				"Applies to",
			]),
			Eyebrow(h, { variant: "mono", className: "w-10 shrink-0", as: "div" }, ["On"]),
			h.div.class("w-7 shrink-0"),
		),
		Arr.map(mappings, (mapping) => mappingRow(h, ctx, mapping)),
	)

const mappingsEmpty = (h: H, ctx: IngestionCtx) =>
	Empty(h, "py-10").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ArrowUpDownIcon", { size: 16 })),
			EmptyTitle(h).children("No attribute mappings yet"),
			EmptyDescription(h).children(
				"Mappings rename span attribute keys that do not follow OpenTelemetry names, so dashboards and alerts find them. Rules apply to new spans only.",
			),
		),
		EmptyActions(h).children(addMappingButton(h, ctx), DocsLink(h, docsUrl("otelConventions"))),
	)

/** Two placeholder rows, as the rule and mapping lists draw while they load. */
export const listSkeleton = (h: H) =>
	SkeletonList(h, {
		rows: 2,
		className: "px-4",
		renderRow: () =>
			HStack(h, { gap: "4", align: "center", className: "py-3" }).children(
				h.div
					.class("flex-1 space-y-2")
					.children(
						Skeleton(h, { className: "h-4 w-40" }),
						Skeleton(h, { className: "h-3.5 w-64" }),
					),
				SkeletonSwitch(h),
			),
	})

export const mappingsSection = (h: H, ctx: IngestionCtx) => {
	const result = ctx.queries.mappings
	const failure = failureOf(result)
	return SettingsSection(
		h,
		{
			id: "ingestion-mappings-heading",
			title: "Attribute mappings",
			description: ["Copy or move attribute keys as data arrives. Applies to new data only."],
			padded: false,
			actions: addMappingButton(h, ctx),
		},
		[
			h.div.children(
				failure !== null
					? ErrorState(h, {
							failure,
							title: "Couldn't load mappings",
							onRetry: Msg.ClickedRetryMappings(),
							className: "border-0",
						})
					: !AsyncResult.isSuccess(result)
						? listSkeleton(h)
						: result.value.length === 0
							? mappingsEmpty(h, ctx)
							: mappingsTable(h, ctx, result.value),
			),
		],
	)
}

export const deleteMappingDialog = (h: H, ctx: IngestionCtx) =>
	ConfirmDialog(h, {
		id: "mapping-delete",
		open: ctx.model.isMappingDeleteOpen,
		onClose: Msg.ClosedMappingDelete(),
		title: "Delete attribute mapping?",
		description: [
			"Are you sure you want to delete",
			" ",
			Typography(h, { tone: "foreground", weight: "medium" }).children(
				ctx.model.deletingMapping?.name ?? "",
			),
			"? This action cannot be undone.",
		],
		confirmLabel: "Delete mapping",
		onConfirm: Msg.ClickedConfirmMappingDelete(),
		isPending: ctx.model.isDeletingMapping,
	})
