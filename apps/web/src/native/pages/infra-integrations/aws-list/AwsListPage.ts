// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/aws`: the connected accounts' streamed resources, or the on-ramp while none sends any. */
import { Component } from "@effect/ui"
import { AWS_INFRA_KINDS } from "@maple/domain/aws-infra"
import type { V2AwsIntegration } from "@maple/domain/http/v2"
import { pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { resourceViews } from "../../../../page/infra-integrations/aws/derive"
import { AppRoute, hrefOf } from "../../../../route"
import { platformSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportSource } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle } from "../../../kit/DetailHeader"
import { HeroFieldChip } from "../../../kit/InfraIntegrationParts"
import { ViewTabStrip } from "../../../kit/InfraListParts"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import {
	ReadAwsFleet,
	ReadAwsSparks,
	ReadTracedServices,
	RefreshAwsInfra,
	RetryAwsFleet,
	RetryAwsStatus,
} from "../../../queries/aws-infra"
import { ResolveInfraWindow } from "../../../queries/infra"
import { AwsStatus } from "../../../queries/integrations"
import { FrameControls, initFrame, pickedSearch, resetSearch, windowOf } from "../../infra/kit/Frame"
import { valueOf } from "../../infra/kit/results"
import {
	activeKind,
	AwsListDef,
	AwsListMessage as Msg,
	type AwsSearch,
	CompleteAwsReloadSpin,
	DEFAULT_PRESET,
	type H,
} from "./def"
import { AwsBody } from "./view"

export const awsSearchHref = (search: AwsSearch) => hrefOf(AppRoute.InfraAws({ search }))

const navigate = (search: AwsSearch) => Navigate.make({ url: awsSearchHref(search), isReplace: false })

const MANAGE_HREF = hrefOf(AppRoute.Integrations({ search: { integration: "aws" } }))

/** "4417-2213-9045 · us-east-1, eu-central-1 · metrics every minute", ids and regions in mono. */
const Description = (h: H, status: V2AwsIntegration | null) => {
	if (status === null || status.connections.length === 0)
		return "CloudWatch metrics for every ECS service, instance, load balancer, database, function and queue."
	const regions = [
		...new Set(Arr.flatMap(status.connections, (connection) => connection.metric_stream?.regions ?? [])),
	]
	const mono = (text: string) => Typography(h, { size: "xs", tone: "soft", mono: true }).children(text)
	return h.span.children(
		mono(
			Arr.join(
				Arr.map(status.connections, (connection) => connection.account_id),
				" · ",
			),
		),
		...(regions.length === 0 ? [] : [" · ", mono(Arr.join(regions, ", "))]),
		" · metrics every minute",
	)
}

export const AwsListPageNoDeps = AwsListDef.make({
	init: ($) => $.set(initFrame()),
	update: {
		ChangedSearch: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value })),
		ClickedClearSearch: ($) => $.run(navigate({ ...$.props.search, q: undefined })),
		ClickedRegion: ($, { region }) => $.run(navigate({ ...$.props.search, region })),
		ClickedScope: ($, { scope }) => $.run(navigate({ ...$.props.search, scope })),
		ClickedRetryFleet: ($) => $.run(RetryAwsFleet.make({})),
		ClickedRetryStatus: ($) => $.run(RetryAwsStatus.make({})),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshAwsInfra.make({}))
				.run(CompleteAwsReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) => $.run(navigate(pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
	},
	subscriptions: () => [reportSource(platformSource("aws"))],
	view: (h, model) => {
		const search = h.props.search
		const window = windowOf(h.queries.window)
		const status = valueOf(h.queries.status)
		const fleet = valueOf(h.queries.fleet)
		const accounts = status?.connections.length ?? 0
		const active = activeKind(search, fleet)
		// The kind tabs, once the status and the fleet have both read.
		const tabs =
			status === null || fleet === null || active === undefined
				? undefined
				: ViewTabStrip(
						h,
						"AWS resource kinds",
						Arr.map(fleet, (read) => ({
							id: read.kind,
							title: `${AWS_INFRA_KINDS[read.kind].title} ${resourceViews(read).length}`,
							href: awsSearchHref({ ...search, tab: read.kind, scope: undefined }),
						})),
						active,
					)
		return DashboardPage(
			h,
			{
				gap: "lg",
				titleContent: DetailTitle(h, {
					title: ["AWS"],
					description: [Description(h, status)],
					trailing:
						accounts === 0
							? []
							: [
									HeroFieldChip(h, {
										label: pluralize(accounts, "account"),
										value: accounts.toLocaleString(),
										isValueFirst: true,
									}),
								],
				}),
				tabs,
				actions: HStack(h, { gap: "2", wrap: true }).children(
					LinkButton(h, { size: "sm", variant: "outline", href: MANAGE_HREF }, [
						Icon(h, "GearIcon"),
						"Manage accounts",
					]),
					FrameControls(h, {
						id: "aws-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						isReloading: model.isReloading,
						isFailed: AsyncResult.isFailure(h.queries.status),
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
				),
			},
			[
				h.div.class(cn(vstackClass({ gap: "4" }))).children(
					AwsBody(h, search, h.queries.status, h.queries.fleet, {
						window,
						sparks: valueOf(h.queries.sparks) ?? [],
						traced: valueOf(h.queries.traced),
					}),
				),
			],
		)
	},
})

export const AwsListPage = AwsListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		AwsStatus.layer,
		ReadAwsFleet.layer,
		ReadAwsSparks.layer,
		ReadTracedServices.layer,
		RefreshAwsInfra.layer,
		RetryAwsFleet.layer,
		RetryAwsStatus.layer,
		...appRequestsLayer,
	]),
)
