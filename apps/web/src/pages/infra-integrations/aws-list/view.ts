/** The AWS list's body (Effect UI), as the Foldkit `aws/list/view`: band, toolbar, table, empty states. */
import { AWS_INFRA_KIND_IDS, AWS_INFRA_KINDS, type AwsInfraKindId } from "@maple/domain/aws-infra"
import type { V2AwsIntegration } from "@maple/domain/http/v2"
import { countLabel, pluralize } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { FleetRead, SparkRead } from "../model/aws/data"
import {
	BAND_CELLS,
	filterViews,
	HEALTH_TONE,
	regionsOf,
	type ResourceView,
	resourceViews,
	sparkIndex,
	summaryOf,
} from "../model/aws/derive"
import type { TracedService } from "../model/kit/traced"
import { providerBrand } from "../../../kit/providers"
import { AppRoute, hrefOf } from "../../../route"
import { DataTableEmpty } from "../../../kit/DataTable"
import { IntegrationConnectCta, IntegrationNotConnected } from "../../../kit/IntegrationEmpty"
import {
	FleetBand,
	FleetBandLoading,
	SearchToolbar,
	type SearchToolbarOptions,
} from "../../../kit/InfraListParts"
import type { InfraWindow } from "../../../queries/infra"
import { failureOf, valueOf } from "../../infra/kit/results"
import { type AwsListMessage, AwsListMessage as Msg, type AwsSearch, type H, activeKind } from "./def"
import { AwsTable, AwsTableLoading, type TableContext } from "./AwsTable"
import { pickTimeSearch } from "../../../kit/view-tabs"

const nameLabel = (kind: AwsInfraKindId) => AWS_INFRA_KINDS[kind].identity[0]?.[0] ?? "Resource"

const Toolbar = (
	h: H,
	search: AwsSearch,
	kind: AwsInfraKindId,
	options: Pick<SearchToolbarOptions<AwsListMessage>, "children" | "trailing"> = {},
) =>
	SearchToolbar(h, {
		id: "aws-search",
		value: search.q ?? "",
		placeholder: `Filter ${pluralize(2, AWS_INFRA_KINDS[kind].noun)}…`,
		onInput: (value) => Msg.ChangedSearch({ value }),
		onClear: Msg.ClickedClearSearch(),
		...options,
	})

/** The kind in the URL, or the first tab's: the band, the live search and the table's columns. */
export const AwsLoading = (h: H, search: AwsSearch) => {
	const kind = Option.getOrElse(
		Arr.findFirst(AWS_INFRA_KIND_IDS, (id) => id === search.tab),
		() => "ecs" as const,
	)
	return h.div
		.class("space-y-4")
		.children(FleetBandLoading(h, 2), Toolbar(h, search, kind), AwsTableLoading(h, kind, nameLabel(kind)))
}

const Band = (h: H, search: AwsSearch, kind: AwsInfraKindId, views: ReadonlyArray<ResourceView>) => {
	const summary = summaryOf(views)
	const noun = AWS_INFRA_KINDS[kind].noun
	return FleetBand(h, {
		total: summary.total,
		noun,
		caption:
			summary.needsLook === 0
				? `Every ${noun} is healthy`
				: `${summary.healthy} healthy · ${summary.needsLook} need a look`,
		segments: Arr.map(["ok", "warn", "crit", "idle"] as const, (health) => ({
			key: health,
			count: summary.counts[health],
			className: TONE_FILL[HEALTH_TONE[health]],
		})),
		cells: Arr.map(BAND_CELLS[kind], (cell) => ({
			scope: cell.scope,
			label: cell.label,
			hint: cell.hint,
			value: summary.byScope[cell.scope] ?? 0,
			tone: HEALTH_TONE[cell.tone],
		})),
		activeScope: search.scope,
		onScopeChange: (scope) => Msg.ClickedScope({ scope }),
	})
}

const RegionButtons = (h: H, search: AwsSearch, regions: ReadonlyArray<string>) =>
	// A region picked on another kind stays clearable here.
	regions.length < 2 && search.region === undefined
		? []
		: Arr.map([undefined, ...regions], (region) =>
				Button(h, { size: "sm", variant: search.region === region ? "secondary" : "outline" }, [
					region ?? "All regions",
				])
					.attr("aria-pressed", search.region === region ? "true" : "false")
					.on("click", Msg.ClickedRegion({ region })),
			)

export type BodyReads = Readonly<{
	window: InfraWindow | null
	sparks: ReadonlyArray<SparkRead>
	traced: ReadonlyArray<TracedService> | null
}>

const tableContext = (reads: BodyReads, search: AwsSearch): TableContext => {
	const window = reads.window?.window ?? null
	const startMs = window === null ? 0 : toEpochMs(window.startTime)
	const endMs = window === null ? 0 : toEpochMs(window.endTime)
	return {
		sparks: sparkIndex(reads.sparks),
		traced: reads.traced,
		window: {
			startMs,
			endMs,
			bucketMs:
				window === null
					? 0
					: Num.multiply(chartBucketSeconds(window.startTime, window.endTime), 1000),
		},
		windowMs: Num.subtract(endMs, startMs),
		timeSearch: pickTimeSearch(search),
	}
}

const KindView = (h: H, search: AwsSearch, read: FleetRead, reads: BodyReads, isWaiting: boolean) => {
	if (read.failed)
		return DataTableEmpty(h, [
			`Couldn't load the ${AWS_INFRA_KINDS[read.kind].title} metrics. `,
			Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on("click", Msg.ClickedRetryFleet()),
		])
	const views = resourceViews(read)
	const shown = filterViews(views, search)
	const noun = AWS_INFRA_KINDS[read.kind].noun
	return h.div.class("space-y-4").children(
		Band(h, search, read.kind, views),
		Toolbar(h, search, read.kind, {
			children: RegionButtons(h, search, regionsOf(views)),
			trailing:
				shown.length === views.length
					? `${countLabel(views.length, noun)} · problems first`
					: `${shown.length} of ${countLabel(views.length, noun)}`,
		}),
		shown.length === 0
			? DataTableEmpty(h, [`No ${pluralize(2, noun)} match. Clear the filters to see them all.`])
			: AwsTable(h, {
					kind: read.kind,
					nameLabel: nameLabel(read.kind),
					views: shown,
					allViews: views,
					context: tableContext(reads, search),
					isWaiting,
				}),
	)
}

const FEATURES = [
	{
		label: "Access",
		title: "One read-only role",
		description: "A CloudFormation stack creates it. Maple reads metadata, never your data.",
	},
	{
		label: "Security",
		title: "No stored secret",
		description: "The role trusts only short-lived tokens Maple signs for this connection.",
	},
	{
		label: "Metrics",
		title: "Streamed from CloudWatch",
		description: "ECS, EC2, load balancers, RDS, Lambda and SQS, matched to your traces.",
	},
]

const AwsIcon = (h: H) => Icon(h, "AwsIcon", { size: 16 })

/** Connected, but nothing streamed yet: say which step is missing, never show placeholders. */
// Metrics that arrive win over the connection state: a stream set up outside Maple still reads.
const NoMetrics = (h: H, status: V2AwsIntegration) => {
	if (status.connections.length === 0)
		return status.available
			? IntegrationConnectCta(h, {
					brand: providerBrand("aws"),
					features: FEATURES,
					hint: "Deploy a read-only role, pick regions and services, then Maple streams their CloudWatch metrics.",
					label: "Connect AWS",
					href: hrefOf(AppRoute.SourcesNew({ search: { integration: "aws" } })),
				})
			: IntegrationNotConnected(h, {
					icon: AwsIcon(h),
					title: "AWS can't be connected here yet",
					description:
						"Maple streams CloudWatch metrics for ECS, EC2, load balancers, RDS, Lambda and SQS, and matches them to your traces.",
					integration: "aws",
					actionLabel: "Connect AWS",
				})
	const streaming = Arr.filter(status.connections, (connection) => connection.metric_stream !== null)
	if (streaming.length === 0)
		return IntegrationNotConnected(h, {
			icon: AwsIcon(h),
			title: "Metrics are off",
			description:
				"The connected accounts have no metric stream, so AWS sends Maple nothing. Add one and deploy the stack again.",
			integration: "aws",
			actionLabel: "Stream metrics",
		})
	const error = Option.flatMapNullishOr(
		Arr.findFirst(streaming, (connection) => connection.metrics_last_error !== null),
		(connection) => connection.metrics_last_error,
	)
	const regions = [
		...new Set(Arr.flatMap(streaming, (connection) => connection.metric_stream?.regions ?? [])),
	]
	return IntegrationNotConnected(h, {
		icon: AwsIcon(h),
		title: "Waiting for the first metrics",
		description: Option.getOrElse(
			error,
			() =>
				`CloudWatch streams ${Arr.join(regions, ", ")} once the stack is deployed again. Metrics land a few minutes after that.`,
		),
		integration: "aws",
		actionLabel: "Check the connection",
		actionVariant: "outline",
	})
}

const FleetView = (
	h: H,
	search: AwsSearch,
	status: V2AwsIntegration,
	fleet: ReadonlyArray<FleetRead>,
	reads: BodyReads,
	isWaiting: boolean,
) => {
	const active = activeKind(search, fleet)
	const read = Arr.findFirst(fleet, (entry) => entry.kind === active)
	if (Option.isNone(read) || active === undefined) return NoMetrics(h, status)
	return KindView(h, search, read.value, reads, isWaiting)
}

const failureCard = (h: H, failure: LoadFailure, title: string, onRetry: AwsListMessage) =>
	ErrorState(h, { failure, title, onRetry })

/** The body: the connections first, then the fleet, each with its loading and failure state. */
export const AwsBody = (
	h: H,
	search: AwsSearch,
	status: AsyncResult.AsyncResult<V2AwsIntegration, LoadFailure>,
	fleet: AsyncResult.AsyncResult<ReadonlyArray<FleetRead>, LoadFailure>,
	reads: BodyReads,
) => {
	const statusValue = valueOf(status)
	const statusFailure = failureOf(status)
	if (statusValue === null)
		return statusFailure === null
			? AwsLoading(h, search)
			: failureCard(h, statusFailure, "Couldn't load the AWS integration", Msg.ClickedRetryStatus())
	const fleetValue = valueOf(fleet)
	const fleetFailure = failureOf(fleet)
	if (fleetValue === null)
		return fleetFailure === null
			? AwsLoading(h, search)
			: failureCard(h, fleetFailure, "Couldn't load AWS metrics", Msg.ClickedRetryFleet())
	return FleetView(h, search, statusValue, fleetValue, reads, fleet.waiting)
}
