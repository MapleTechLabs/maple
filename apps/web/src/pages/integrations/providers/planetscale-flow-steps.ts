/**
 * PlanetScale's Connect step (Effect UI), as `view-flow-planetscale`: authorize, the branch metrics
 * choice with its service token form, and what the grant found. Choose data and Go live are
 * `planetscale-flow-view`.
 */
import type { Html } from "effect/ui/html"
import type { V2PlanetScaleDatabaseList, V2PlanetScaleIntegration } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import * as Field from "@maple/views/kit/Field"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Number as Num, String as Str } from "effect"
import type { PlanetscaleMetricsMethod } from "../../infra-integrations/model/planetscale/integration/planetscale"
import { metricsAuthOf } from "../../infra-integrations/model/planetscale/setup-steps"
import { catalogEntry } from "../model/catalog"
import { ChoiceTiles, FlowColumns, FlowRail, FoundChips, StatusRow, StepCard } from "../../../kit/ConnectFlow"
import { RuledSection, WhereToFind } from "../../../kit/ConnectFlowParts"
import type { ProviderCardProps } from "../detail/provider-card"
import { isAccessBlocked } from "./planetscale-flow"
import {
	PlanetscaleCardMessage as Msg,
	type PlanetscaleCardModel,
	type TokenField,
} from "./planetscale-model"
import { inventoryCountsOf } from "./planetscale-parts"

type H = Html.H<Msg>

const DOCS_HREF = catalogEntry("planetscale").docsUrl
export const DOCS = DOCS_HREF === undefined ? null : { label: "Setup docs", href: DOCS_HREF }

const ReadsRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "What Maple reads",
		items: [
			{
				icon: "DatabaseIcon",
				title: "Databases and branches",
				detail: "Names, regions, production flag",
			},
			{
				icon: "ChartLineIcon",
				title: "Query insights",
				detail: "Top queries per branch, from PlanetScale",
			},
			{
				icon: "ChartBarIcon",
				title: "Branch metrics",
				detail: "CPU, memory, connections, replication lag",
			},
			{
				icon: "BellIcon",
				title: "Deploy requests",
				detail: "Opened, deployed and closed, on your charts",
			},
		],
		trust: "Maple asks for read-only access and never changes your databases. Revoke the grant in PlanetScale or disconnect from the source page.",
		timeNote: "Takes about 3 minutes",
		docs: DOCS,
	})

/** Authorize, Reconnect: opens the PlanetScale popup through the page. */
export const ConnectButton = (
	h: H,
	props: ProviderCardProps,
	label: string,
	variant: "default" | "outline",
) =>
	Button(
		h,
		{
			variant,
			size: variant === "outline" ? "sm" : undefined,
			className: "w-fit",
			isDisabled: props.isStarting || props.disconnect.isPending,
			isLoading: props.isStarting,
		},
		variant === "outline"
			? [label]
			: [Icon(h, "PlanetScaleIcon", { size: 14 }), label, Icon(h, "ExternalLinkIcon", { size: 12 })],
	).on("click", Msg.ClickedConnect())

const Muted = (h: H, text: string) => Typography(h, { size: "sm", tone: "muted", as: "p" }).children(text)

const AuthorizePart = (h: H, props: ProviderCardProps, status: V2PlanetScaleIntegration | null) => {
	if (status === null || (!status.connected && !status.pending_org_selection))
		return VStack(h, { gap: "3" }).children(
			Muted(
				h,
				"PlanetScale opens in a new window. Approve access for your organization. If the grant covers several organizations, you pick one on the next step.",
			),
			ConnectButton(h, props, "Continue with PlanetScale", "default"),
		)
	if (status.revoked_at !== null)
		return VStack(h, { gap: "3" }).children(
			Muted(
				h,
				"The authorization was revoked in PlanetScale, so Maple can no longer read this organization.",
			),
			ConnectButton(h, props, "Reconnect PlanetScale", "default"),
		)
	if (status.detected_permissions?.readDatabases === false)
		return VStack(h, { gap: "3" }).children(
			Muted(
				h,
				`The grant for ${status.organization ?? "this organization"} was approved without the read_databases scope, so Maple cannot list databases, branches or query insights. Keep every box checked when PlanetScale asks.`,
			),
			ConnectButton(h, props, "Reconnect with read_databases", "default"),
		)
	return HStack(h, { gap: "3", justify: "between" }).children(
		HStack(h, { gap: "2", align: "center", inline: true, as: "span", className: "text-sm" }).children(
			Icon(h, "CircleCheckIcon", { size: 14, className: "text-severity-info" }),
			status.organization === null ? "Authorized" : `Authorized for ${status.organization}`,
		),
		ConnectButton(h, props, "Reconnect", "outline"),
	)
}

const TokenInput = (
	h: H,
	model: PlanetscaleCardModel,
	field: TokenField,
	options: Readonly<{ label: string; placeholder: string }>,
) => {
	const fieldModel = field === "id" ? model.tokenId : model.tokenSecret
	const state = Field.stateOf(fieldModel, false)
	const ids: Field.FieldIds = {
		control: `ps-token-${field}`,
		label: `ps-token-${field}-label`,
		error: `ps-token-${field}-error`,
	}
	return Field.Field(h, { className: "items-stretch gap-1.5", state }).children(
		Field.FieldLabel(h, { ids, state }).children(options.label),
		Input(h, { id: ids.control, type: field === "secret" ? "password" : "text", fieldState: state })
			.attrs({ autocomplete: "off", placeholder: options.placeholder })
			.value(fieldModel.value)
			.on("input", ({ value }) => Msg.ChangedToken({ field, value }))
			.on("focus", Msg.FocusedToken({ field }))
			.on("blur", Msg.BlurredToken({ field }))
			.attrs({ "aria-labelledby": ids.label }),
	)
}

const TokenForm = (
	h: H,
	model: PlanetscaleCardModel,
	status: V2PlanetScaleIntegration,
	isAttached: boolean,
) => {
	const isReady = Str.trim(model.tokenId.value) !== "" && Str.trim(model.tokenSecret.value) !== ""
	const tokensUrl =
		status.organization === null
			? "https://app.planetscale.com"
			: `https://app.planetscale.com/${encodeURIComponent(status.organization)}/settings/service-tokens`
	return h.form
		.class(vstackClass({ gap: "4" }))
		.on("submit", Msg.SubmittedToken())
		.children(
			HStack(h, {
				gap: "2",
				align: "center",
				justify: "between",
				wrap: true,
				className: typographyClass({ size: "xs", tone: "muted" }),
			}).children(
				h.span.children(
					"Give the token one permission on every database you want metrics for: ",
					Typography(h, { tone: "foreground", mono: true }).children("read_metrics_endpoints"),
				),
				WhereToFind(h, "Create a token in PlanetScale", tokensUrl),
			),
			h.div.class("grid grid-cols-1 gap-3 @2xl/page:grid-cols-2").children(
				TokenInput(h, model, "id", { label: "Service token ID", placeholder: "Token ID" }),
				TokenInput(h, model, "secret", {
					label: "Service token secret",
					placeholder: "pscale_tkn_...",
				}),
			),
			HStack(h, { gap: "2", wrap: true }).children(
				Button(h, { type: "submit", isDisabled: !isReady, isLoading: model.isSavingToken }, [
					Icon(h, "KeyIcon", { size: 14 }),
					model.tokenError === null ? "Check and save token" : "Check token again",
				]),
				isAttached &&
					Button(h, { variant: "outline", isDisabled: model.isSavingToken }, ["Cancel"]).on(
						"click",
						Msg.ClickedReplaceToken(),
					),
			),
		)
}

/** The Connect step's metrics choice: picked, else what the connection uses today. */
const metricsMethodOf = (
	model: PlanetscaleCardModel,
	status: V2PlanetScaleIntegration,
): PlanetscaleMetricsMethod => model.metricsMethod ?? metricsAuthOf(status)

const MetricsPart = (h: H, model: PlanetscaleCardModel, status: V2PlanetScaleIntegration) => {
	const isAttached = metricsAuthOf(status) === "service_token"
	const method = metricsMethodOf(model, status)
	const select = (next: PlanetscaleMetricsMethod) =>
		isAttached ? undefined : Msg.SelectedMetricsMethod({ method: next })
	return RuledSection(h).children(
		Heading(h, { level: 3, variant: "subsection" }).children("Branch metrics"),
		ChoiceTiles(h, [
			{
				title: "PlanetScale metrics API",
				description: "Maple polls it on this grant every 5 minutes. Nothing to paste.",
				tag: "Recommended",
				isSelected: method === "api",
				onSelect: select("api"),
			},
			{
				title: "Service token",
				description: "Scrapes the Prometheus endpoints instead. Needs a token with one permission.",
				isSelected: method === "service_token",
				onSelect: select("service_token"),
			},
		]),
		method === "service_token" &&
			(isAttached && !model.isReplacingToken
				? HStack(h, { gap: "3", justify: "between" }).children(
						Typography(h, { size: "sm", tone: "muted" }).children(
							"A service token is attached. Branch metrics are scraped with it.",
						),
						Button(h, { variant: "outline", size: "sm" }, ["Use a different token"]).on(
							"click",
							Msg.ClickedReplaceToken(),
						),
					)
				: TokenForm(h, model, status, isAttached)),
	)
}

/** Databases shown as chips; the rest are counted. */
const MAX_DATABASE_CHIPS = 8

/** The databases the inventory found, as chips under the status row. */
const DatabaseChips = (h: H, databases: V2PlanetScaleDatabaseList | null) => {
	const list = databases?.databases ?? []
	const hidden = Num.ReducerMax.combine(0, Num.subtract(list.length, MAX_DATABASE_CHIPS))
	return list.length === 0
		? []
		: [
				FoundChips(h, [
					...Arr.map(Arr.take(list, MAX_DATABASE_CHIPS), (db) => ({
						label: db.name,
						detail: countLabel(db.branches.length, "branch", "branches"),
					})),
					...(hidden > 0 ? [{ label: `+${hidden} more` }] : []),
				]),
			]
}

const ConnectStatus = (
	h: H,
	props: ProviderCardProps,
	model: PlanetscaleCardModel,
	status: V2PlanetScaleIntegration | null,
	databases: V2PlanetScaleDatabaseList | null,
) => {
	if (props.isStarting)
		return StatusRow(h, { tone: "working", text: "Waiting for you to approve in PlanetScale…" })
	if (status === null || (!status.connected && !status.pending_org_selection))
		return StatusRow(h, {
			tone: "idle",
			text: "Not authorized yet. This step moves on by itself when you approve in PlanetScale.",
		})
	if (status.revoked_at !== null)
		return StatusRow(h, {
			tone: "error",
			text: "Blocked. The authorization was revoked, so collection is paused until you reconnect.",
		})
	if (status.detected_permissions?.readDatabases === false)
		return StatusRow(h, {
			tone: "error",
			text: `Blocked. The grant for ${status.organization ?? "this organization"} cannot read databases, so Maple cannot list databases or branches.`,
		})
	if (model.isSavingToken)
		return StatusRow(h, { tone: "working", text: "Checking the token with PlanetScale…" })
	if (model.tokenError !== null)
		return StatusRow(h, {
			tone: "error",
			text: `Couldn't check this token. ${model.tokenError} Nothing was saved; the authorization is kept.`,
		})
	if (!status.connected)
		return StatusRow(h, {
			tone: "ok",
			text: "Authorized. The grant covers several organizations; pick one on the next step.",
		})
	const counts = inventoryCountsOf(databases)
	return StatusRow(
		h,
		{
			tone: "ok",
			text: `Authorized for ${status.organization ?? "your organization"}${
				counts === null ? "." : `. Found ${countLabel(counts.databases, "database")}.`
			}`,
		},
		DatabaseChips(h, databases),
	)
}

export const ConnectStep = (
	h: H,
	props: ProviderCardProps,
	model: PlanetscaleCardModel,
	status: V2PlanetScaleIntegration | null,
	databases: V2PlanetScaleDatabaseList | null,
) => {
	const canPickMetrics = status !== null && status.connected && !isAccessBlocked(status)
	return FlowColumns(
		h,
		[
			StepCard(
				h,
				{
					icon: "PlanetScaleIcon",
					title: "Authorize PlanetScale",
					note: "Read-only access",
				},
				[
					AuthorizePart(h, props, status),
					canPickMetrics && status !== null && MetricsPart(h, model, status),
				],
			),
			ConnectStatus(h, props, model, status, databases),
		],
		ReadsRail(h),
	)
}
