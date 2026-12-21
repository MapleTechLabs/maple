/**
 * Chat and email digest eligibility planning, digest item assembly, and burst digest dispatch.
 */
import {
	type AlertDeliveryFailure,
	type AlertPersistenceError,
	type AlertRuleStoredConfigInvalidError,
	AlertValidationError,
} from "@maple/domain/http"
import type { AlertDeliveryEventRow, AlertDestinationRow, AlertIncidentRow } from "@maple/db/tables"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import { SKIPPED_POST_PREFIX } from "@maple/backend-notifications/alert-delivery-rows"
import type { AlertDestinationDeliveryApi } from "@maple/backend-notifications/AlertDestinationDelivery"
import type { ChatAlertPosterApi } from "@maple/backend-notifications/ChatAlertPoster"
import {
	buildChatDigestBlocks,
	CHAT_DIGEST_THRESHOLD,
	type ChatDigestItem,
} from "@maple/backend-notifications/delivery/chat-digest"
import { ledgerResult, type makeDeliverySendLedger } from "@maple/backend-notifications/delivery/send-ledger"
import { Array as Arr, Cause, Effect, Metric, Number as Num, Option, Predicate, Record, Ref } from "effect"
import { DELIVERY_LEASE_TTL_MS, type DeliveryLeaseOps } from "./alert-delivery-leases"
import type { LatePageOps } from "./alert-delivery-late-pages"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import { decodeStoredAlertRuleMetadata, type StoredAlertRuleRow } from "./AlertRuleModel"
import {
	type AlertDestinationStorageError,
	decodeAlertRuleIdSync,
	decodeAlertSeveritySync,
	isolate,
	parseDeliveryPayload,
} from "./alert-service-shared"

/** More queued opens and resolves than this, of one rule for one email destination, go out as one email. */
export const EMAIL_DIGEST_THRESHOLD = 5

export interface BatchDigestPlan {
	readonly digestOf: ReadonlyMap<
		AlertDeliveryEventRow["id"],
		Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow>
	>
	readonly laneOf: (row: AlertDeliveryEventRow) => string
}

/**
 * Groups eligible burst rows into chat digests (> `CHAT_DIGEST_THRESHOLD` per enabled chat
 * destination) and email digests (> `EMAIL_DIGEST_THRESHOLD` trigger/resolve rows per enabled
 * email destination & rule without mixing incidents that also have individual rows).
 */
export const planBatchDigests = (
	rows: ReadonlyArray<AlertDeliveryEventRow>,
	destinationFor: (row: AlertDeliveryEventRow) => AlertDestinationRow | undefined,
): BatchDigestPlan => {
	const isDigestible = (row: AlertDeliveryEventRow) => destinationFor(row)?.enabled === true
	// Bursts of more than CHAT_DIGEST_THRESHOLD for one enabled chat destination.
	const chatGroups = Arr.filter(
		Record.values(
			Arr.groupBy(
				Arr.filter(
					rows,
					(row) =>
						row.eventType !== "test" && isDigestible(row) && destinationFor(row)?.type === "chat",
				),
				(row) => row.destinationId,
			),
		),
		(group) => group.length > CHAT_DIGEST_THRESHOLD,
	)
	// Bursts of more than EMAIL_DIGEST_THRESHOLD opens and resolves of one rule for one enabled
	// email destination. Escalation steps, reminders and acknowledgements stay their own email,
	// and so does every row of an incident that has one, so its rows keep their queue order.
	const emailDigestible = (row: AlertDeliveryEventRow) =>
		(row.eventType === "trigger" || row.eventType === "resolve") &&
		!Predicate.hasProperty(row.payloadJson, "escalation") &&
		isDigestible(row) &&
		destinationFor(row)?.type === "email"
	const laneKey = (row: AlertDeliveryEventRow) => `${row.destinationId}\u0000${row.incidentId ?? row.id}`
	const individualLanes = new Set(
		Arr.map(
			Arr.filter(rows, (row) => !emailDigestible(row)),
			laneKey,
		),
	)
	const emailGroups = Arr.filter(
		Record.values(
			Arr.groupBy(
				Arr.filter(rows, (row) => emailDigestible(row) && !individualLanes.has(laneKey(row))),
				(row) => `${row.destinationId}\u0000${row.ruleId}`,
			),
		),
		(group): group is Arr.NonEmptyArray<AlertDeliveryEventRow> =>
			group !== undefined && group.length > EMAIL_DIGEST_THRESHOLD,
	)
	const digestGroups = [...chatGroups, ...emailGroups]
	// Each row maps to its digest; the digest goes out where its first row sits in batch order.
	const digestOf = new Map(
		Arr.flatMap(digestGroups, (group) => Arr.map(group, (row) => [row.id, group] as const)),
	)
	// A digest is one lane: its incidents have no row outside it (see `individualLanes`), so
	// the other incidents keep their own lanes and the destination its row concurrency.
	const laneOf = (row: AlertDeliveryEventRow) => digestOf.get(row.id)?.[0].id ?? row.incidentId ?? row.id
	return { digestOf, laneOf }
}

type DeliverySendLedger = ReturnType<typeof makeDeliverySendLedger>

export type DigestRecoverableError =
	| AlertValidationError
	| AlertDeliveryFailure
	| AlertPersistenceError
	| AlertDestinationStorageError
	| AlertRuleStoredConfigInvalidError

export interface DeliveryDigestDeps {
	readonly now: Effect.Effect<number>
	readonly destinationDelivery: AlertDestinationDeliveryApi
	readonly chatAlertPoster: ChatAlertPosterApi
	readonly resolveNotificationLinkUrl: AlertIncidentNotifications["resolveNotificationLinkUrl"]
	readonly sendLedger: DeliverySendLedger
	readonly leases: DeliveryLeaseOps
	readonly latePages: LatePageOps
	readonly processedCount: Ref.Ref<number>
	readonly ruleFor: (row: AlertDeliveryEventRow) => StoredAlertRuleRow | undefined
	readonly incidentFor: (row: AlertDeliveryEventRow) => AlertIncidentRow | undefined
	readonly finishLanded: (
		row: AlertDeliveryEventRow,
		destinationType: AlertDestinationRow["type"] | undefined,
		result: {
			readonly providerMessage: string
			readonly providerReference: string | null
			readonly responseCode: number | null
		},
		at: { readonly attemptedAt: number; readonly landedAt: number; readonly resolveIfLate: boolean },
	) => Effect.Effect<boolean, AlertPersistenceError>
	readonly recordDeliveryFailure: (
		row: AlertDeliveryEventRow,
		currentTime: number,
		failure: { readonly message: string; readonly kind: string; readonly retryable: boolean },
	) => Effect.Effect<void, AlertPersistenceError>
	readonly clearDestinationFailureStreak: (
		destinationId: AlertDestinationRow["id"],
		currentTime: number,
	) => Effect.Effect<void, AlertPersistenceError>
	readonly recoverDeliveryFailure: (
		row: AlertDeliveryEventRow,
		error: DigestRecoverableError,
		countable?: boolean,
	) => Effect.Effect<void, AlertPersistenceError>
	readonly recoverDeliveryDefect: (
		row: AlertDeliveryEventRow,
		cause: Cause.Cause<never>,
	) => Effect.Effect<void, AlertPersistenceError>
}

export const makeDeliveryDigestOps = (deps: DeliveryDigestDeps) => {
	const {
		now,
		destinationDelivery,
		chatAlertPoster,
		resolveNotificationLinkUrl,
		sendLedger,
		leases,
		latePages,
		processedCount,
		ruleFor,
		incidentFor,
		finishLanded,
		recordDeliveryFailure,
		clearDestinationFailureStreak,
		recoverDeliveryFailure,
		recoverDeliveryDefect,
	} = deps
	const { hydrateDestination, composeLinkUrl, dispatchEmailDigest } = destinationDelivery

	// A chat digest shows where each incident stands now; an email digest, like a single
	// alert email, the severity its event was raised at.
	const digestItemAt = (severityOf: "incident" | "event") =>
		Effect.fnUntraced(function* (row: AlertDeliveryEventRow) {
			const incident = incidentFor(row) ?? null
			const ruleRow = ruleFor(row) ?? null
			// Best effort per line: one unreadable payload must not sink the whole digest.
			const parsedPayload = yield* Effect.option(parseDeliveryPayload(row.payloadJson))
			const payloadRule = Option.getOrUndefined(parsedPayload)?.rule
			const storedRule =
				ruleRow === null
					? null
					: yield* Effect.option(decodeStoredAlertRuleMetadata(ruleRow)).pipe(
							Effect.map(Option.getOrNull),
						)
			const groupKey = incident?.groupKey ?? payloadRule?.groupKey ?? null
			const signalType = ruleRow?.signalType ?? incident?.signalType ?? payloadRule?.signalType
			return {
				ruleName: ruleRow?.name ?? payloadRule?.name ?? "Alert",
				eventType: row.eventType,
				severity: decodeAlertSeveritySync(
					(severityOf === "incident"
						? (incident?.severity ?? payloadRule?.severity)
						: (payloadRule?.severity ?? incident?.severity)) ?? "warning",
				),
				groupKey,
				groupLabel: payloadRule?.groupLabel ?? incident?.groupLabel ?? null,
				...Option.match(Option.fromUndefinedOr(signalType), {
					onNone: () => undefined,
					onSome: (signalType) => ({ signalType }),
				}),
				linkUrl: resolveNotificationLinkUrl(
					{
						serviceNames: storedRule?.serviceNames ?? [],
						groupBy: storedRule?.groupBy ?? null,
					},
					groupKey,
					incident === null ? null : row.incidentId,
				),
			} satisfies ChatDigestItem
		})
	const chatDigestItem = digestItemAt("incident")
	const emailDigestItem = digestItemAt("event")

	const finalizeDigest = Effect.fnUntraced(function* (
		destinationRow: AlertDestinationRow,
		claimed: Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow>,
		claimTime: number,
		result: {
			readonly providerMessage: string
			readonly providerReference: string | null
			readonly posted: boolean
		},
	) {
		const landedAt = yield* now
		// First, in its own write, as for a single delivery. A skipped post reached nobody.
		if (result.posted)
			yield* sendLedger.recordSent(
				{
					orgId: destinationRow.orgId,
					destinationId: destinationRow.id,
					deliveryKeys: Arr.map(claimed, (row) => row.deliveryKey),
				},
				// A digest's stale pages are failed, not sent: every sent row needs its all-clear.
				{ attemptedAt: claimTime, sentAt: landedAt, resolveIfLate: true },
				{
					providerMessage: result.providerMessage,
					providerReference: result.providerReference,
					responseCode: null,
				},
			)
		yield* Metric.update(AlertingMetrics.deliveriesSucceededTotal, claimed.length)
		// Before any row is finalized, so a failed write cannot strand a later row's all-clear.
		// A digest the workspace skipped reached nobody and needs none.
		if (result.posted) {
			// Only a page whose incident left open can need one. A failed read tries every row.
			const late = yield* latePages.lateResolveCandidates(claimed).pipe(
				Effect.retry({ times: 2 }),
				Effect.catch((error) =>
					Effect.logWarning("A digest's late pages could not be read, checking each row").pipe(
						Effect.annotateLogs({ error: error.message }),
						Effect.as<ReadonlyArray<AlertDeliveryEventRow>>(claimed),
					),
				),
			)
			yield* Effect.forEach(
				late,
				(row) =>
					latePages.resolveLatePage(row, landedAt).pipe(
						Effect.retry({ times: 2 }),
						isolate("A page that landed after its incident resolved could not be resolved", {
							deliveryKey: row.deliveryKey,
						}),
					),
				{ discard: true },
			)
		}
		// The rows share one outcome, so each write covers them all, fenced by this worker's claim.
		const held = yield* leases.recordLandedDeliveries(claimed, landedAt, {
			attemptedAt: claimTime,
			providerMessage: result.providerMessage,
			providerReference: result.providerReference,
			responseCode: null,
			errorMessage: null,
		})
		yield* leases
			.recordIncidentDeliveries(
				Arr.filter(claimed, (row) => held.has(row.id)),
				claimTime,
			)
			.pipe(
				isolate("A delivered digest could not be recorded on its incidents", {
					destinationId: destinationRow.id,
				}),
			)
		yield* clearDestinationFailureStreak(destinationRow.id, claimTime)
	})

	/** The chat post of a digest; a skipped workspace is a success that reached nobody. */
	const sendChatDigest = (
		destinationRow: AlertDestinationRow,
		sendable: Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow>,
		claimTime: number,
	) =>
		Effect.gen(function* () {
			const hydrated = yield* hydrateDestination(destinationRow)
			const config = hydrated.secretConfig
			if (config.type !== "chat")
				return yield* new AlertValidationError({
					message: "Chat destination has a non-chat config",
					details: [],
				})
			const items = yield* Effect.forEach(sendable, chatDigestItem)
			const posted = yield* chatAlertPoster.post({
				orgId: destinationRow.orgId,
				workspaceId: config.workspaceId,
				channelId: config.channelId,
				blocks: buildChatDigestBlocks(items, composeLinkUrl(null), claimTime),
			})
			return {
				providerMessage:
					posted.messageId === null
						? `${SKIPPED_POST_PREFIX} alert notifications are off for this ${posted.connectorName} workspace`
						: `Delivered to ${posted.connectorName} #${config.channelName} in a digest of ${sendable.length}`,
				providerReference: posted.messageId,
				posted: posted.messageId !== null,
			}
		})

	/**
	 * One email for a burst of one rule's opens and resolves, to each member. Each member's
	 * send stops before `leaseUntil`, which `processDigest` keeps renewing.
	 */
	const sendEmailDigest = (
		destinationRow: AlertDestinationRow,
		sendable: Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow>,
		leaseUntil: Ref.Ref<number>,
		leaseStopped: Ref.Ref<boolean>,
	) =>
		Effect.gen(function* () {
			const hydrated = yield* hydrateDestination(destinationRow)
			const config = hydrated.secretConfig
			if (config.type !== "email")
				return yield* new AlertValidationError({
					message: "Email destination has a non-email config",
					details: [],
				})
			const items = yield* Effect.forEach(sendable, emailDigestItem)
			const first = sendable[0]
			const result = yield* dispatchEmailDigest(
				destinationRow,
				config.members,
				decodeAlertRuleIdSync(first.ruleId),
				ruleFor(first)?.name ?? items[0].ruleName,
				ruleFor(first) === undefined,
				items,
				leases.withinDeliveryLease(leaseUntil, leaseStopped),
			)
			return {
				providerMessage: `${result.providerMessage} in a digest of ${sendable.length}`,
				providerReference: null,
				posted: true,
			}
		})

	// One message for a burst to one destination; each row still finalizes on its own.
	const processDigest = Effect.fn("AlertsService.processDigest")(function* (
		destinationRow: AlertDestinationRow,
		group: ReadonlyArray<AlertDeliveryEventRow>,
	) {
		const claimTime = yield* now
		if (!Arr.isReadonlyArrayNonEmpty(group)) return
		const claimedIds = yield* leases.claimDeliveryEvents(
			Arr.map(group, (row) => row.id),
			claimTime,
		)
		const claimed = Arr.filter(group, (row) => claimedIds.has(row.id))
		if (!Arr.isReadonlyArrayNonEmpty(claimed)) return
		// Rows a stalled earlier digest already sent are recorded from the ledger, not sent again.
		const recorded = yield* sendLedger.sentFor({
			orgId: destinationRow.orgId,
			destinationId: destinationRow.id,
			deliveryKeys: Arr.map(claimed, (row) => row.deliveryKey),
		})
		const unsent = Arr.filter(claimed, (row) => !recorded.has(row.deliveryKey))
		// An email digest's unsent claims are renewed together until each has its outcome, so no
		// other worker can reclaim one between the send and its finalize. Recovered rows are never
		// renewed: one locked by a stalled write would block the renewal and run the others out.
		const leaseUntil = yield* Ref.make(Num.sum(claimTime, DELIVERY_LEASE_TTL_MS))
		const covered = yield* Ref.make<Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow["id"]>>(
			Arr.map(Arr.isReadonlyArrayNonEmpty(unsent) ? unsent : claimed, (row) => row.id),
		)
		// Started before the recovery below, which can be slow.
		if (destinationRow.type === "email" && Arr.isReadonlyArrayNonEmpty(unsent))
			yield* Effect.forkScoped(leases.keepDeliveryLease(covered, leaseUntil))
		yield* Effect.forEach(
			claimed,
			(row) => {
				const sent = recorded.get(row.deliveryKey)
				return sent === undefined
					? Effect.void
					: finishLanded(row, destinationRow.type, ledgerResult(sent), {
							attemptedAt: sent.attemptedAt,
							landedAt: sent.sentAt,
							resolveIfLate: sent.resolveIfLate,
						}).pipe(
							isolate("A recorded send could not be finalized", {
								deliveryKey: row.deliveryKey,
							}),
						)
			},
			{ discard: true },
		)
		if (!Arr.isReadonlyArrayNonEmpty(unsent)) return
		// Pages in the digest go out only for incidents still open, and steps only while unacknowledged.
		const staleSteps = yield* latePages.stalePages(unsent)
		const sendable = Arr.filter(unsent, (row) => !staleSteps.has(row.id))
		if (Arr.isReadonlyArrayNonEmpty(sendable))
			yield* Ref.set(
				covered,
				Arr.map(sendable, (row) => row.id),
			)
		yield* Effect.forEach(
			Arr.filter(unsent, (row) => staleSteps.has(row.id)),
			(row) =>
				recordDeliveryFailure(row, claimTime, {
					message: staleSteps.get(row.id) ?? "Not sent",
					kind: "incident",
					retryable: false,
				}),
			{ discard: true },
		)
		if (!Arr.isReadonlyArrayNonEmpty(sendable)) return
		yield* Ref.update(processedCount, (count) => Num.sum(count, sendable.length))
		yield* Metric.update(AlertingMetrics.deliveriesAttemptedTotal, sendable.length)
		yield* Effect.annotateCurrentSpan({
			"maple.delivery.destination_id": destinationRow.id,
			"maple.delivery.destination_type": destinationRow.type,
			"maple.delivery.digest_size": sendable.length,
		})
		const leaseStopped = yield* Ref.make(false)
		const send =
			destinationRow.type === "email"
				? sendEmailDigest(destinationRow, sendable, leaseUntil, leaseStopped)
				: sendChatDigest(destinationRow, sendable, claimTime)
		yield* send.pipe(
			Effect.matchEffect({
				// Nothing reached anyone: every row takes its own failed attempt and retry, unless
				// the lease guard stopped the send.
				onFailure: (error) =>
					Effect.flatMap(Ref.get(leaseStopped), (stopped) =>
						stopped
							? leases.leaveToLease(sendable)
							: Effect.forEach(
									sendable,
									(row, index) =>
										recoverDeliveryFailure(row, error, index === 0).pipe(
											isolate("Alert delivery recovery failed", {
												deliveryKey: row.deliveryKey,
											}),
										),
									{ discard: true },
								),
					),
				onSuccess: (result) => finalizeDigest(destinationRow, sendable, claimTime, result),
			}),
			Effect.catchDefect((defect) =>
				Effect.forEach(
					sendable,
					(row) =>
						recoverDeliveryDefect(row, Cause.die(defect)).pipe(
							isolate("Alert delivery recovery failed", {
								deliveryKey: row.deliveryKey,
							}),
						),
					{ discard: true },
				),
			),
		)
	}, Effect.scoped)

	return { processDigest } as const
}
