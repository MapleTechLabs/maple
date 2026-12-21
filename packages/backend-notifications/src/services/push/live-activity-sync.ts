import type { OrgId } from "@maple/domain/http"
import { Array as Arr, Clock, Duration, Effect, Number as Num } from "effect"
import type { ApnsAlert, ApnsClientApi } from "@maple/backend-platform/Apns"
import { nonInterruptCause } from "@maple/backend-platform/describe-cause"
import type { LiveActivitiesServiceApi, LiveActivity } from "./LiveActivitiesService"
import type { MobileDevice } from "./MobileDevicesService"
import {
	buildLiveActivitySeries,
	renderIncidentPush,
	renderLiveActivityAttributes,
	renderLiveActivityState,
	type IncidentPushEvent,
	type LiveActivityPayload,
} from "./mobile-push-render"

/**
 * The `ActivityAttributes` type name in the iOS app. Apple matches the `start`
 * push to a declared activity by this exact string — rename the Swift type and
 * every start push silently does nothing.
 * See `IncidentActivityAttributes.swift`.
 */
const LIVE_ACTIVITY_ATTRIBUTES_TYPE = "IncidentActivityAttributes"

/**
 * How long a Live Activity's content is presented as current. Past it iOS dims
 * the numbers, which is the honest rendering: alert checks run on a schedule,
 * and a value nobody has refreshed in 20 minutes is not "now".
 */
const LIVE_ACTIVITY_STALE_SECONDS = Num.multiply(20, 60)

/**
 * How long after a critical incident opens its own card may still be on the way to a phone. The
 * first page goes out in the same tick, before the phone has reported the card it was sent.
 */
export const TRIGGER_START_IN_FLIGHT_MS = Num.multiply(2, 60_000)

/** A resolved incident stays on the Lock Screen briefly, then clears itself. */
const LIVE_ACTIVITY_DISMISS_SECONDS = Num.multiply(5, 60)

export interface LiveActivitySyncDeps {
	readonly apns: ApnsClientApi
	readonly activities: LiveActivitiesServiceApi
	readonly ignoreLogged: (
		message: string,
		annotations: Record<string, unknown>,
	) => <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>
	readonly sendConcurrency: number
	readonly sendTimeout: Duration.Duration
}

export const makeLiveActivitySync = ({
	apns,
	activities,
	ignoreLogged,
	sendConcurrency,
	sendTimeout,
}: LiveActivitySyncDeps) => {
	/**
	 * Start the Lock Screen card on each phone, through its push-to-start token. Best effort:
	 * a rejected start is a log line, and a dead start token does not mean a dead device (the
	 * notification token is separate), so nothing is disabled here.
	 */
	const startLiveActivities = (
		starters: ReadonlyArray<{ readonly device: MobileDevice; readonly startToken: string }>,
		payload: LiveActivityPayload,
		alert: ApnsAlert,
		incident: { readonly orgId: OrgId; readonly incidentId: string },
	) =>
		Effect.forEach(
			starters,
			({ device, startToken }) =>
				apns
					.sendLiveActivity({
						pushToken: startToken,
						environment: device.environment,
						bundleId: device.bundleId,
						event: "start",
						attributesType: LIVE_ACTIVITY_ATTRIBUTES_TYPE,
						attributes: payload.attributes,
						contentState: payload.contentState,
						alert,
						staleAfterSeconds: LIVE_ACTIVITY_STALE_SECONDS,
					})
					.pipe(
						Effect.timeout(sendTimeout),
						Effect.flatMap((result) =>
							result.outcome === "sent"
								? Effect.void
								: Effect.logWarning("Live Activity: start push rejected").pipe(
										Effect.annotateLogs({
											orgId: incident.orgId,
											deviceId: device.id,
											incidentId: incident.incidentId,
											reason: result.reason,
										}),
									),
						),
						Effect.ignore({ log: "Warn", message: "Live Activity: start push failed" }),
					),
			{ concurrency: sendConcurrency, discard: true },
		)

	/**
	 * The Lock Screen half of a critical incident.
	 *
	 * A `trigger` starts an activity on every phone that handed over a
	 * push-to-start token — the app need never have been opened. A
	 * `renotify` refreshes the numbers on the activities that are running,
	 * and a `resolve` ends them with a final "recovered" state that clears
	 * itself a few minutes later.
	 *
	 * Best effort in the same sense as the alert push: this runs after the
	 * notifications have gone out, and every failure is a log line.
	 */
	const syncLiveActivities = Effect.fn("MobilePushService.syncLiveActivities")(function* (
		event: IncidentPushEvent,
		registered: ReadonlyArray<MobileDevice>,
	) {
		// `test` never touches the Lock Screen: a rule being tried out must
		// not put a fake incident in front of someone.
		if (event.eventType === "test") return
		const nowMs = yield* Clock.currentTimeMillis
		// Read once per event, and only past the point where we know an
		// activity will actually receive it — see `recentValues`.
		const contentStateFor = Effect.fn("MobilePushService.liveActivityContentState")(function* () {
			const recent =
				event.recentValues === undefined
					? []
					: // Cause, not error: the typed channel is already `never`, so the
						// only way this read hurts anyone is a defect — and a chart is
						// not worth losing the push that puts a critical incident on
						// someone's Lock Screen.
						yield* event.recentValues.pipe(
							Effect.catchCauseFilter(nonInterruptCause, () =>
								Effect.succeed([] as ReadonlyArray<number>),
							),
						)
			return renderLiveActivityState(event, nowMs, buildLiveActivitySeries(event, recent))
		})

		if (event.eventType === "trigger") {
			// Warnings stay in the notification list. A Live Activity occupies
			// the Lock Screen until it is dealt with, which is a claim only a
			// critical incident earns.
			if (event.severity !== "critical") return
			const starters = Arr.flatMap(registered, (device) =>
				device.liveActivityStartToken !== null && device.preferences.criticalIncidents
					? [{ device, startToken: device.liveActivityStartToken }]
					: [],
			)
			if (starters.length === 0) return
			yield* startLiveActivities(
				starters,
				{
					attributes: renderLiveActivityAttributes(event, nowMs),
					contentState: yield* contentStateFor(),
				},
				renderIncidentPush(event).alert,
				{ orgId: event.orgId, incidentId: event.incidentId },
			)
			return
		}

		const running = yield* activities
			.listActive(event.orgId, event.incidentId)
			.pipe(
				Effect.catch((error) =>
					Effect.logWarning("Live Activity: could not list running activities").pipe(
						Effect.annotateLogs({ orgId: event.orgId, error: error.message }),
						Effect.as([] as ReadonlyArray<LiveActivity>),
					),
				),
			)
		if (running.length === 0) return
		const contentState = yield* contentStateFor()

		const byDeviceId = new Map(Arr.map(registered, (device) => [device.id as string, device]))
		const isEnd = event.eventType === "resolve"
		yield* Effect.forEach(
			running,
			(activity) =>
				Effect.gen(function* () {
					const device = byDeviceId.get(activity.deviceId)
					// The device unregistered while its activity was running, or its
					// owner no longer reads telemetry. Nothing can be pushed without
					// knowing which APNs host to use, so the row is closed rather
					// than retried forever.
					if (device === undefined) {
						yield* activities.end(activity.id, "device_unregistered").pipe(
							ignoreLogged("Live Activity: could not close the activity row", {
								orgId: event.orgId,
								incidentId: event.incidentId,
								activityId: activity.id,
							}),
						)
						return
					}
					const result = yield* apns
						.sendLiveActivity({
							pushToken: activity.pushToken,
							environment: device.environment,
							bundleId: device.bundleId,
							event: isEnd ? "end" : "update",
							contentState,
							staleAfterSeconds: LIVE_ACTIVITY_STALE_SECONDS,
							dismissAfterSeconds: isEnd ? LIVE_ACTIVITY_DISMISS_SECONDS : undefined,
							// An update nobody is looking at should not wake the
							// phone; the end is worth delivering promptly.
							priority: isEnd ? 10 : 5,
						})
						.pipe(
							Effect.timeout(sendTimeout),
							Effect.orElseSucceed(() => ({
								outcome: "failed" as const,
								status: 0,
								reason: "send_failed",
								retryable: true,
							})),
						)
					// The row closes when the incident resolved, or when Apple says
					// the activity's token is gone — the user dismissed it.
					const endedReason = isEnd
						? "incident_resolved"
						: result.outcome === "unregistered"
							? result.reason
							: null
					if (endedReason !== null) {
						yield* activities.end(activity.id, endedReason).pipe(
							ignoreLogged("Live Activity: could not close the activity row", {
								orgId: event.orgId,
								incidentId: event.incidentId,
								activityId: activity.id,
							}),
						)
					}
					if (result.outcome === "failed") {
						yield* Effect.logWarning("Live Activity: update push rejected").pipe(
							Effect.annotateLogs({
								orgId: event.orgId,
								incidentId: event.incidentId,
								status: result.status,
								reason: result.reason,
							}),
						)
					}
				}),
			{ concurrency: sendConcurrency, discard: true },
		)
	})

	return { startLiveActivities, syncLiveActivities }
}
