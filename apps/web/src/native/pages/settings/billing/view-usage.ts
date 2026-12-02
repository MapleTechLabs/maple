// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Billing tab's usage table: included vs overage per feature, its cost and its paid overage cap. */
import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { AI_CREDITS_FEATURE_ID } from "@maple/domain/billing"
import { formatCurrency } from "@maple/domain/format"
import type { BillingCustomer } from "@maple/domain/http"
import { isStorageFeatureId as isStorageFeature } from "@maple/domain/storage-pricing"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Swatch } from "@maple/views/kit/Swatch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option, Schema } from "effect"
import {
	formatCount,
	formatCredits,
	formatUsage,
	formatUsageAgainst,
} from "../../../../page/kit/billing/usage"
import { capApplies, parseCapInput, spendLimitFor } from "../../../../page/settings/billing/controls"
import {
	FEATURE_COLORS,
	type FeatureSpend,
	featureUnit,
	rateCaption,
	SPEND_FEATURES,
	type SpendModel,
	usageMeter,
} from "../../../../page/settings/billing/spend"
import { AppRoute, hrefOf } from "../../../../route"
import { GatedControl } from "../../../kit/GatedControl"
import { type BillingCtx, BillingTabMessage as Msg, CAP_INPUT_ID, SpendFeatureId, valueOf } from "./model"

type H = Html.H<Msg>

/** The open cap editor's input, focused as it opens. */
export const BillingCapInput = Html.ref("BillingCapInput", "input")

/** Bytes for GB features, a count otherwise. */
const featureUsage = (featureId: string, value: number): string =>
	featureUnit(featureId) === "GB" ? formatUsage(value) : formatCount(value)

/** A volume with its unit: "164.00 GB", "3,412 sessions", "41.20 GB-month", or dollars for AI credits ("$4.20"). */
const withUnit = (featureId: string, value: number) =>
	featureId === AI_CREDITS_FEATURE_ID
		? formatCredits(value)
		: isStorageFeature(featureId)
			? `${value.toFixed(2)} GB-month`
			: featureUnit(featureId) === "GB"
				? featureUsage(featureId, value)
				: `${formatCount(value)} ${featureUnit(featureId)}`

/** "164.00 GB of 100.00 GB": usage against the allotment, or what stands in for one. */
const usageLine = (feature: FeatureSpend): string => {
	const used = withUnit(feature.featureId, feature.used)
	if (feature.unlimited) return `${used}, unlimited`
	if (feature.included === null)
		return feature.ratePerUnit === null ? `${used}, not on your plan` : `${used}, no allotment`
	if (feature.featureId === AI_CREDITS_FEATURE_ID || isStorageFeature(feature.featureId))
		return `${used} of ${withUnit(feature.featureId, feature.included)}`
	return featureUnit(feature.featureId) === "GB"
		? formatUsageAgainst(feature.used, feature.included)
		: `${formatCount(feature.used)} of ${withUnit(feature.featureId, feature.included)}`
}

export const UsageTableSkeleton = (h: H) =>
	Panel(h).children(
		Arr.map(SPEND_FEATURES, (featureId) =>
			HStack(h, { gap: "4", align: "center", className: "border-b px-3 py-3 last:border-b-0" })
				.key(featureId)
				.children(
					Skeleton(h, { className: "h-4 w-32" }),
					Skeleton(h, { className: "h-1 flex-1" }),
					Skeleton(h, { className: "h-4 w-16" }),
					Skeleton(h, { className: "h-4 w-40" }),
				),
		),
	)

const capHint = (feature: FeatureSpend, parsed: ReturnType<typeof parseCapInput>) =>
	!parsed.valid
		? "Enter zero or more, or leave empty for no cap."
		: parsed.cap === null
			? "Empty removes the cap."
			: feature.included === null
				? "Paid overage."
				: `Paid overage. Stops at ${withUnit(feature.featureId, feature.included + parsed.cap)}`

const CapEditor = (h: H, ctx: BillingCtx, feature: FeatureSpend) => {
	const { model } = ctx
	const parsed = parseCapInput(model.capDraft)
	return VStack(h, { gap: "1.5" }).children(
		HStack(h, { gap: "1.5" }).children(
			InputGroup(h, { className: "w-28" }).children(
				InputGroupInput(h, {
					id: CAP_INPUT_ID,
					type: "text",
					controlClassName: typographyClass({ numeric: true }),
				})
					.ref(BillingCapInput)
					.attrs({
						"aria-label": `${feature.label} paid overage cap`,
						inputmode: "decimal",
						placeholder: "No cap",
					})
					.value(model.capDraft)
					.on("input", ({ value }) => Msg.ChangedCap({ value }))
					.on("keydown", ({ key }) => Msg.PressedCapKey({ key })),
				InputGroupAddon(h, { align: "inline-end" }).children(
					InputGroupText(h).children(featureUnit(feature.featureId)),
				),
			),
			Button(h, { size: "sm", isLoading: model.isSavingCap, isDisabled: !parsed.valid }, ["Save"]).on(
				"click",
				Msg.ClickedSaveCap(),
			),
			Button(h, { size: "sm", variant: "ghost", isDisabled: model.isSavingCap }, ["Cancel"]).on(
				"click",
				Msg.ClickedCancelCap(),
			),
		),
		h.p
			.class(cn("text-2xs", parsed.valid ? "text-muted-foreground" : "text-destructive-foreground"))
			.children(capHint(feature, parsed)),
	)
}

/** The cap cell at rest: the cap and where usage stops, or why a cap does not apply. */
const CapSummary = (h: H, feature: FeatureSpend, cap: number | undefined) => {
	if (!capApplies(feature)) {
		const reason = feature.unlimited
			? "Unlimited"
			: feature.overageAllowed === false
				? "Hard cap at included"
				: isStorageFeature(feature.featureId)
					? "Not capped"
					: "Not billed"
		return Typography(h, { tone: "muted" }).children(reason)
	}
	if (cap === undefined) return Typography(h, { tone: "muted" }).children("Uncapped")
	const isReached = feature.overageUnits > 0 && feature.overageUnits >= cap
	return VStack(h, { shrink: true }).children(
		Typography(h, { numeric: true }).children(
			cap === 0 ? "No overage" : `+${withUnit(feature.featureId, cap)}`,
		),
		h.span
			.class(cn("text-2xs", isReached ? "text-severity-error" : "text-muted-foreground"))
			.children(
				isReached
					? feature.featureId === AI_CREDITS_FEATURE_ID
						? "Cap reached, AI features paused"
						: "Cap reached, new data rejected"
					: feature.included === null
						? "Paid overage"
						: `Stops at ${withUnit(feature.featureId, feature.included + cap)}`,
			),
	)
}

/** Bytes ingest rules dropped for a signal this cycle; never metered, so never billed. */
const DroppedLine = (h: H, ctx: BillingCtx, featureId: string): ReadonlyArray<View.Content<Msg>> => {
	const stats = valueOf(ctx.queries.ruleStats)
	const signal = Option.getOrUndefined(
		Arr.findFirst(stats?.signals ?? [], (entry) => entry.signal === featureId),
	)
	return signal === undefined || signal.dropped_bytes <= 0
		? []
		: [
				Typography(h, { size: "2xs", tone: "muted", numeric: true, truncate: true }).children(
					`${formatUsage(signal.dropped_bytes / 1e9)} dropped by rules, not billed`,
				),
			]
}

/** The AI credits row's link to the page that breaks the spend down. */
const AiCreditsLink = (h: H, feature: FeatureSpend): ReadonlyArray<View.Content<Msg>> =>
	feature.featureId === AI_CREDITS_FEATURE_ID
		? [
				Typography(h, { size: "2xs" }).children(
					TextLink(h, { href: hrefOf(AppRoute.BillingAiCredits()), tone: "primary" }).children(
						"Details",
					),
				),
			]
		: []

const FeatureRow = (
	h: H,
	ctx: BillingCtx,
	spend: SpendModel,
	customer: BillingCustomer,
	feature: FeatureSpend,
) => {
	const { model } = ctx
	const cap = spendLimitFor(customer, feature.featureId)?.overageLimit
	const isHardCapped = feature.overageAllowed === false && !feature.unlimited
	const hasOverage = feature.overageUnits > 0 && !isHardCapped
	const meter = usageMeter(feature)
	const isEditing = model.editingCap === feature.featureId
	const featureId = Option.getOrNull(Schema.decodeUnknownOption(SpendFeatureId)(feature.featureId))
	const color = FEATURE_COLORS[feature.featureId]
	return TableRow(h, cn(isEditing && "bg-surface-sunken"))
		.key(feature.featureId)
		.children(
			TableCell(h).children(
				HStack(h, { gap: "2", shrink: true }).children(
					Swatch(h, { color, round: true, ariaHidden: true }),
					Typography(h, { truncate: true }).children(feature.label),
				),
			),
			TableCell(h).children(
				VStack(h, { gap: "1.5", shrink: true }).children(
					SegmentedBar(h, {
						className: "h-1 w-full rounded-none bg-muted",
						total: 100,
						segments: [
							{ key: "included", value: meter.included, color },
							{ key: "overage", value: meter.overage, className: "bg-primary" },
						],
					}),
					Typography(h, { size: "2xs", tone: "muted", numeric: true, truncate: true }).children(
						usageLine(feature),
					),
					...DroppedLine(h, ctx, feature.featureId),
					...AiCreditsLink(h, feature),
				),
			),
			TableCell(h, "text-right").children(
				VStack(h, { align: "end" }).children(
					h.span
						.class(cn(typographyClass({ numeric: true }), !hasOverage && "text-muted-foreground"))
						.children(
							isHardCapped && feature.overageUnits > 0
								? "Rejected"
								: formatCurrency(feature.overageCents / 100, spend.currency),
						),
					Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
						rateCaption(feature),
					),
				),
			),
			TableCell(h).children(
				isEditing
					? CapEditor(h, ctx, feature)
					: HStack(h, { gap: "2", justify: "between" }).children(
							CapSummary(h, feature, cap),
							capApplies(feature) && featureId !== null
								? GatedControl(h, ctx.props, "billing:manage", (isLocked) => {
										const edit = Button(
											h,
											{
												size: "sm",
												variant: "ghost",
												isDisabled: isLocked || model.isSavingCap,
											},
											["Edit"],
										).attr("aria-label", `Edit ${feature.label} cap`)
										return isLocked
											? edit
											: edit.on("click", Msg.ClickedEditCap({ featureId }))
									})
								: null,
						),
			),
		)
}

/** One row per billable feature: included vs overage, its cost, and the paid overage cap. */
export const UsageTable = (h: H, ctx: BillingCtx, spend: SpendModel, customer: BillingCustomer) =>
	Panel(h).children(
		Table(h).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Feature"], "w-44"),
					TableHead(h, ["Usage"]),
					TableHead(h, ["Overage"], "w-28 text-right"),
					TableHead(h, ["Overage cap"], "w-60"),
				),
			),
			TableBody(h).children(
				Arr.map(spend.features, (feature) => FeatureRow(h, ctx, spend, customer, feature)),
			),
		),
	)
