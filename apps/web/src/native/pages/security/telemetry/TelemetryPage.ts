// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/security/exposure` and `/security/runtimes` (Effect UI) as one page: telemetry the org already
 * sends, so no code-audit plan gates them. Each tab reads its own endpoint the first time it shows,
 * and a tab change keeps what either has read.
 */
import type { View } from "@effect/ui"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer, CloseRailSheet } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import { ReadTelemetryClock, SecurityExposure, SecurityRuntimes } from "../../../queries/security-telemetry"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import { RetryTelemetry, TelemetryMessage as Msg } from "./messages"
import { type Clock, exposureBody, telemetryLoading } from "./view-exposure"
import { runtimesBody } from "./view-runtimes"

export const TelemetryTab = Schema.Literals(["exposure", "runtimes"])
export type TelemetryTab = typeof TelemetryTab.Type

export const TelemetryProps = nativePageProps({ tab: TelemetryTab })
type TelemetryProps = typeof TelemetryProps.Type

const TelemetryDef = Html.component({
	name: "SecurityTelemetryPage",
	props: TelemetryProps,
	model: Schema.Struct({}),
	message: Msg,
	queries: {
		clock: { query: ReadTelemetryClock, args: ({ props }) => ({ orgId: props.context.orgId }) },
		exposure: {
			query: SecurityExposure,
			args: ({ props }) =>
				props.tab === "exposure"
					? { orgId: props.context.orgId, timeZone: props.context.timeZone }
					: undefined,
		},
		runtimes: {
			query: SecurityRuntimes,
			args: ({ props }) =>
				props.tab === "runtimes"
					? { orgId: props.context.orgId, timeZone: props.context.timeZone }
					: undefined,
		},
	},
})

type Impl = Parameters<typeof TelemetryDef.make>[0]

const update: Impl["update"] = {
	ClickedRetry: ($) => $.run(RetryTelemetry.make({})),
	ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
}

const ERROR_TITLE = {
	exposure: "Couldn't load scanner traffic",
	runtimes: "Couldn't load service runtimes",
} as const satisfies Record<TelemetryTab, string>

/** One tab's read: placeholders until it answers, its error with Try again, or its panels. */
const tabBody = <A, E extends LoadFailure>(
	h: Html.H<Msg>,
	tab: TelemetryTab,
	result: AsyncResult.AsyncResult<A, E>,
	body: (value: A) => ReadonlyArray<View.Content<Msg>>,
): ReadonlyArray<View.Content<Msg>> => {
	const failed = (failure: LoadFailure) => [
		ErrorState(h, { failure, title: ERROR_TITLE[tab], onRetry: Msg.ClickedRetry() }),
	]
	return AsyncResult.matchWithError(result, {
		onInitial: () => telemetryLoading(h),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: ({ value }) => body(value),
	})
}

const view: Impl["view"] = (h) => {
	const { props, queries } = h
	const clock: Clock = {
		nowMs: AsyncResult.isSuccess(queries.clock) ? queries.clock.value : 0,
		timeZone: props.context.timeZone,
	}
	return SecurityLayout(
		h,
		{
			...securityRailFlags(props.context),
			source: props.tab,
			rails: railSheetsOf(props, Msg.ClosedRailSheet()),
		},
		props.tab === "exposure"
			? tabBody(h, "exposure", queries.exposure, (exposure) => exposureBody(h, exposure, clock))
			: tabBody(h, "runtimes", queries.runtimes, (runtimes) => runtimesBody(h, runtimes, clock)),
	)
}

const subscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs(breadcrumbsOf($.props.tab)),
	reportRails(SECURITY_RAIL),
]

export const TelemetryPageNoDeps = TelemetryDef.make({
	init: ($) => $.set({}),
	update,
	subscriptions,
	view,
})

/** The page with its reads. */
export const TelemetryPage = TelemetryPageNoDeps.pipe(
	Component.provide([
		ReadTelemetryClock.layer,
		SecurityExposure.layer,
		SecurityRuntimes.layer,
		RetryTelemetry.layer,
		...appRequestsLayer,
	]),
)

export type { TelemetryProps }
