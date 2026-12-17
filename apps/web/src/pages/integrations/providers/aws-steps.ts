// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One AWS connection's status as steps (role, metric stream, deliveries) and what its stream stored
 * in the last hour, as `view-aws`'s step list and ingest panel.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { AWS_METRICS_OFF } from "@maple/domain/aws"
import type { V2AwsConnection, V2AwsIngest } from "@maple/domain/http/v2"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/icons.generated"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { awsStreamOf } from "../model/derive"
import { ColumnHead, DataTable, NUMERIC_CELL } from "../../../kit/DataTable"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionHeading } from "../../../kit/SectionHeading"

type Content<M> = View.Content<M>

export const SMALL = typographyClass({ size: "xs", tone: "muted" })

export const roleName = (connection: V2AwsConnection) =>
	Str.split("/")(connection.role_arn).at(-1) ?? connection.role_arn

type StepState = "done" | "current" | "warn" | "crit" | "todo"

type Step<M> = Readonly<{ title: string; state: StepState; detail: ReadonlyArray<Content<M> | string> }>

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

const stepGlyph = <M>(h: Html.H<M>, state: StepState) =>
	state === "todo"
		? // Not reached yet: an empty ring where the others carry a mark.
			h.span.attrs({
				class: "m-px block size-3.5 shrink-0 rounded-full border border-dashed border-muted-foreground",
				"aria-hidden": "true",
			})
		: Icon(h, STEP_GLYPH[state].icon, {
				size: 16,
				className: cn("shrink-0", STEP_GLYPH[state].className),
			})

export const StepList = <M>(h: Html.H<M>, steps: ReadonlyArray<Step<M>>) =>
	h.ol.attrs({ class: "flex w-full flex-col gap-2.5", "aria-label": "Connection status" }).children(
		...Arr.map(steps, (step) =>
			HStack(h, { gap: "2.5", align: "stretch", as: "li" })
				.attr("data-step-state", step.state)
				.children(
					h.span.class("mt-0.5").children(stepGlyph(h, step.state)),
					VStack(h, { gap: "1", shrink: true, grow: true }).children(
						Typography(h, {
							as: "p",
							size: "sm",
							tone: step.state === "todo" ? "muted" : undefined,
							weight: step.state === "todo" ? undefined : "medium",
						}).children(
							step.title,
							h.span.class("sr-only").children(`: ${STEP_LABEL[step.state]}`),
						),
						step.detail.length === 0
							? null
							: h.p
									.attrs({
										class: cn(
											"text-xs [overflow-wrap:anywhere]",
											step.state === "crit"
												? "text-severity-error"
												: "text-muted-foreground",
										),
										role: step.state === "crit" ? "alert" : undefined,
									})
									.children(...step.detail),
					),
				),
		),
	)

export type Clock = Readonly<{ nowMs: number; timeZone: string }>

const at = <M>(h: Html.H<M>, clock: Clock, value: number | string, prefix: string) =>
	RelativeTime(h, { value, nowMs: clock.nowMs, timeZone: clock.timeZone, prefix })

export const roleStep = <M>(h: Html.H<M>, connection: V2AwsConnection, clock: Clock): Step<M> => {
	const checked =
		connection.last_checked_at === null
			? []
			: [" · ", at(h, clock, connection.last_checked_at, "checked")]
	if (connection.verified_at === null)
		return {
			title: "Deploy the role",
			state: "current",
			detail: [
				connection.last_check_error ??
					`Run the setup script in AWS CloudShell, signed in to account ${connection.account_id}.`,
				...checked,
			],
		}
	if (connection.last_check_error !== null)
		return { title: "Role", state: "crit", detail: [connection.last_check_error, ...checked] }
	if (connection.setup_outdated)
		return {
			title: "Role",
			state: "warn",
			detail: [
				"The deployed stack is older than this connection's setup. Deploy it again.",
				...checked,
			],
		}
	return { title: "Role", state: "done", detail: [`Maple assumes ${roleName(connection)}`, ...checked] }
}

export const streamStep = <M>(connection: V2AwsConnection): Step<M> => {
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
export const deliveryStep = <M>(h: Html.H<M>, connection: V2AwsConnection, clock: Clock): Step<M> => {
	const first = "First delivery"
	const latest = "Latest delivery"
	const stream = awsStreamOf(connection, clock.nowMs)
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
					at(h, clock, stream.since, ""),
					". Run the setup script again: it deploys the stream in each region.",
				],
			}
		case "refused":
			return stream.receivedAt === null
				? { title: first, state: "crit", detail: [stream.error] }
				: {
						title: latest,
						state: "crit",
						detail: [stream.error, " · ", at(h, clock, stream.receivedAt, "last accepted")],
					}
		case "silent":
			return {
				title: latest,
				state: "warn",
				detail: [
					at(h, clock, stream.receivedAt, ""),
					". CloudWatch stopped sending: check that each region's stack still exists, or run the setup script again.",
				],
			}
		case "delivering":
			return { title: latest, state: "done", detail: [at(h, clock, stream.receivedAt, "")] }
	}
}

const INGEST_HEADS = [
	{ label: "Namespace", width: "w-40" },
	{ label: "Region", width: "w-24" },
	{ label: "Metrics", width: "w-16", align: "right" },
	{ label: "Data points", width: "w-24", align: "right" },
	{ label: "Resources", width: "min-w-0 flex-1" },
	{ label: "Newest", width: "w-20" },
] as const

const ingestRow = <M>(h: Html.H<M>, group: V2AwsIngest["groups"][number], clock: Clock) =>
	HStack(h, {
		gap: "4",
		align: "start",
		className: typographyClass({ size: "xs", className: stripClass("row") }),
	})
		.key(`${group.namespace}:${group.region ?? ""}`)
		.attr("role", "row")
		.children(
			Typography(h, { mono: true, truncate: true, className: "w-40 shrink-0" })
				.attr("role", "cell")
				.children(group.namespace),
			Typography(h, { tone: "muted", mono: true, truncate: true, className: "w-24 shrink-0" })
				.attr("role", "cell")
				.children(group.region ?? "unknown"),
			h.span
				.attrs({ class: cn(NUMERIC_CELL, "w-16 shrink-0"), role: "cell" })
				.children(formatNumber(group.metrics)),
			h.span
				.attrs({ class: cn(NUMERIC_CELL, "w-24 shrink-0"), role: "cell" })
				.children(formatNumber(group.data_points)),
			h.span
				.attrs({ class: "min-w-0 flex-1 [overflow-wrap:anywhere]", role: "cell" })
				.children(
					Typography(h, { numeric: true }).children(formatNumber(group.resources)),
					Typography(h, { tone: "muted" }).children(
						` · ${Arr.join(group.sample_resources, ", ")}${group.resources > group.sample_resources.length ? ", ..." : ""}`,
					),
				),
			Typography(h, { tone: "muted", className: "w-20 shrink-0" })
				.attr("role", "cell")
				.children(
					RelativeTime(h, {
						value: group.last_point_at,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						variant: "short",
					}),
				),
		)

/** What the stream stored in the last hour, by namespace and region; regions with nothing are named. */
const ingestBody = <M>(
	h: Html.H<M>,
	connection: V2AwsConnection,
	ingest: V2AwsIngest,
	clock: Clock,
): ReadonlyArray<Content<M>> => {
	if (ingest.groups.length === 0) return [h.p.class(SMALL).children("Nothing stored in the last hour.")]
	const namespaces = new Set(Arr.map(ingest.groups, (group) => group.namespace)).size
	const silentRegions = Arr.filter(
		connection.metric_stream?.regions ?? [],
		(region) => !Arr.some(ingest.groups, (group) => group.region === region),
	)
	return [
		h.p
			.class(SMALL)
			.children(
				`${formatNumber(ingest.data_points)} data points from ${countLabel(namespaces, "namespace")} in the last hour`,
				...(ingest.last_point_at === null
					? []
					: [" · ", at(h, clock, ingest.last_point_at, "newest")]),
			),
		DataTable(
			h,
			{ ariaLabel: "What Maple receives", className: "w-full", isTable: true },
			Arr.map(INGEST_HEADS, (head) => ColumnHead(h, { ...head, isTable: true })),
			Arr.map(ingest.groups, (group) => ingestRow(h, group, clock)),
		),
		...Arr.map(silentRegions, (region) =>
			Typography(h, { size: "xs", tone: "warning", as: "p" }).children(
				`Nothing from ${region} in the last hour. If its resources publish metrics, its stack may not be deployed: run the setup script again.`,
			),
		),
	]
}

/** The ingest of a verified streaming connection; `null` for any other. */
export const IngestPanel = <M>(
	h: Html.H<M>,
	connection: V2AwsConnection,
	slot: AsyncData.AsyncData<V2AwsIngest, LoadFailure> | null,
	clock: Clock,
	onRetry: M,
) => {
	if (connection.metric_stream === null || connection.verified_at === null || slot === null) return null
	const body = (data: V2AwsIngest) => ingestBody(h, connection, data, clock)
	const loading = () => [SkeletonBlock(h, { height: "16" })]
	return VStack(h, { gap: "2", as: "section", className: "w-full border-t pt-3" })
		.attr("aria-label", "What Maple receives")
		.children(
			SectionHeading(h, { title: "What Maple receives", as: "h3" }),
			...AsyncData.match(slot, {
				onIdle: loading,
				onLoading: loading,
				onFailure: (failure) => [
					ErrorState(h, { failure, title: "Couldn't read what this account sends", onRetry }),
				],
				onStale: ({ data }) => body(data),
				onRefreshing: body,
				onSuccess: body,
			}),
		)
}
