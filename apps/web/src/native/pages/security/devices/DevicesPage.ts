// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/security/devices` (Effect UI): failing policies and vulnerable software from the device sources. */
import type { View } from "@effect/ui"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { VStack } from "@maple/views/kit/Stack"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Result, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer, CloseRailSheet } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import { ListDevices, ReadDevicesClock } from "../../../queries/security-devices"
import { PlaceholderRows } from "../Parts"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import { type Devices, screenOf } from "./derive"
import { DevicesMessage as Msg, RetryDevices } from "./messages"
import {
	type Clock,
	FirstSyncPending,
	Forbidden,
	NotConnected,
	PendingNotice,
	SourceLines,
	sourceNotices,
	Summary,
} from "./view-notices"
import { PoliciesSection } from "./view-policies"
import { VulnerabilitiesSection } from "./view-vulnerabilities"

export const DevicesProps = nativePageProps({})

const DevicesModel = Schema.Struct({
	/** Policies whose sample of failing devices is open, by `source:connectionId:policyId`. */
	expanded: Schema.Array(Schema.String),
})

const DevicesDef = Html.component({
	name: "SecurityDevicesPage",
	props: DevicesProps,
	model: DevicesModel,
	message: Msg,
	queries: {
		clock: { query: ReadDevicesClock, args: ({ props }) => ({ orgId: props.context.orgId }) },
		devices: { query: ListDevices, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type H = Html.H<Msg>

/** The read as the page's states take it: `null` while nothing has answered. */
const resultOf = (
	devices: AsyncResult.AsyncResult<Devices, LoadFailure>,
): Result.Result<Devices, LoadFailure> | null =>
	AsyncResult.matchWithError(devices, {
		onInitial: () => null,
		onSuccess: ({ value }) => Result.succeed(value),
		onError: (failure) => Result.fail(failure),
		onDefect: (defect) => Result.fail(toLoadFailure(defect)),
	})

const connectedBody = (
	h: H,
	expanded: ReadonlyArray<string>,
	devices: Devices,
	clock: Clock,
): ReadonlyArray<View.Content<Msg>> => {
	const { sources } = devices
	const notices = sourceNotices(h, sources)
	// Unsynced sources with no error to show are still on their first read.
	const waiting = Arr.filter(
		sources,
		(source) => source.syncedAt === null && !source.authFailed && source.error === null,
	)
	if (!Arr.some(sources, (source) => source.syncedAt !== null))
		return [
			SourceLines(h, sources, clock),
			...notices,
			...(waiting.length > 0 ? [FirstSyncPending(h)] : []),
		]
	return [
		...notices,
		...Arr.map(waiting, (source) => PendingNotice(h, source)),
		VStack(h, { gap: "3" }).children(SourceLines(h, sources, clock), Summary(h, devices)),
		PoliciesSection(h, expanded, devices),
		VulnerabilitiesSection(h, devices),
	]
}

export const DevicesPageNoDeps = DevicesDef.make({
	init: ($) => $.set({ expanded: [] }),
	update: {
		ClickedRetry: ($) => $.run(RetryDevices.make({})),
		ToggledPolicy: ($, { key }) =>
			$.evolve({
				expanded: Arr.contains($.model.expanded, key)
					? Arr.filter($.model.expanded, (open) => open !== key)
					: [...$.model.expanded, key],
			}),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: () => [reportBreadcrumbs(breadcrumbsOf("devices")), reportRails(SECURITY_RAIL)],
	view: (h, model) => {
		const frame = {
			...securityRailFlags(h.props.context),
			source: "devices",
			rails: railSheetsOf(h.props, Msg.ClosedRailSheet()),
		} as const
		const clock: Clock = {
			nowMs: AsyncResult.isSuccess(h.queries.clock) ? h.queries.clock.value : 0,
			timeZone: h.props.context.timeZone,
		}
		const screen = screenOf(resultOf(h.queries.devices))
		switch (screen._tag) {
			case "Loading":
				return SecurityLayout(h, frame, [PlaceholderRows(h, 6)])
			case "Forbidden":
				return SecurityLayout(h, frame, [Forbidden(h)])
			case "Failed":
				return SecurityLayout(h, frame, [
					ErrorState(h, {
						failure: screen.failure,
						title: "Couldn't load device findings",
						onRetry: Msg.ClickedRetry(),
					}),
				])
			case "NotConnected":
				return SecurityLayout(h, frame, [NotConnected(h)])
			case "Connected":
				return SecurityLayout(h, frame, connectedBody(h, model.expanded, screen.devices, clock))
		}
	},
})

/** The page with its reads. */
export const DevicesPage = DevicesPageNoDeps.pipe(
	Component.provide([ListDevices.layer, ReadDevicesClock.layer, RetryDevices.layer, ...appRequestsLayer]),
)
