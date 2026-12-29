/**
 * The dispatch value types, extracted from `AlertDeliveryDispatch` so the
 * transports can depend on them without importing the module that composes the
 * transports (a runtime import cycle).
 *
 * `DispatchContext` is still the pre-refactor 22-field flat shape; collapsing
 * it and its five near-duplicates onto one canonical notification is a later
 * stage. It is moved here unchanged so that stage is a rename, not a move.
 */
import type { AlertComparator, AlertEventType, AlertSeverity, AlertSignalType } from "@maple/domain/http"
import type { AlertDestinationRow } from "@maple/db/tables"
import type { DestinationSecretConfig } from "../AlertDestinationHydration"
import type { AlertCard } from "./alert-card"
import type { SignalDisplay } from "../alert-signal-display"
import type { NotificationTemplateConfig } from "../alert-templating/renderer"

interface DestinationPublicConfig {
	readonly summary: string
	readonly channelLabel: string | null
}

/** The destination columns transports read. */
export type DispatchDestination = Pick<AlertDestinationRow, "id" | "orgId" | "name" | "type">

export interface DispatchContext {
	readonly deliveryKey: string
	readonly destination: DispatchDestination
	readonly publicConfig: DestinationPublicConfig
	readonly secretConfig: DestinationSecretConfig
	readonly ruleId: string
	readonly ruleName: string
	readonly groupKey: string | null
	/** Shown in place of the group key when set, e.g. an anomaly's "checkout (production)". */
	readonly groupLabel?: string | null
	/** The rule name already names the group, so a card does not repeat it as a field. */
	readonly groupInTitle?: boolean
	readonly signalType: AlertSignalType
	/**
	 * How this rule's measured quantity is named and unit-formatted. Resolved
	 * from the rule at dispatch time, because `signalType` alone is the query
	 * kind and cannot name what a `builder_query`/`raw_query` rule measures.
	 * Optional: the escalation/error paths dispatch without an alert rule.
	 */
	readonly signalDisplay?: SignalDisplay | null
	readonly severity: AlertSeverity
	/**
	 * The rule's tier severities. A rule with both a warning and a critical tier
	 * pages critical under its own PagerDuty dedup key. Absent on the
	 * escalation/error paths, which dispatch without an alert rule.
	 */
	readonly ruleSeverities?: ReadonlyArray<AlertSeverity>
	/**
	 * The open incident's severity at dispatch, which can differ from the
	 * queued event's `severity`; absent when no incident is open.
	 */
	readonly incidentSeverity?: AlertSeverity
	/** Highest severity the incident reached; absent when the delivery has no incident. */
	readonly incidentPeakSeverity?: AlertSeverity
	readonly comparator: AlertComparator
	readonly threshold: number
	readonly thresholdUpper: number | null
	readonly eventType: AlertEventType
	readonly incidentId: string | null
	readonly incidentStatus: string
	/** Who acknowledged the open incident, as a name to show; absent or null while unacknowledged. */
	readonly incidentAcknowledgedBy?: string | null
	readonly dedupeKey: string
	readonly windowMinutes: number
	readonly value: number | null
	readonly sampleCount: number | null
	/** Uptime rules only: the failing check's error, snapshotted with the event. */
	readonly detail?: string | null
	/**
	 * User-customized notification template (title + Markdown body, optional
	 * per-destination overrides). `null`/absent → the built-in hardcoded format.
	 * Snapshotted at enqueue time so retries and post-fire edits stay stable.
	 */
	readonly template?: NotificationTemplateConfig | null
	/** Epoch ms the notification was sent — exposed to templates as `sentAt`. */
	readonly sentAtMs?: number
	/**
	 * Unicode sparkline of the rule's recent observed values, or absent when
	 * the series was unavailable or too short to be worth drawing.
	 *
	 * Text rather than an image because this has to survive where images do not
	 * — a phone's lock screen, a push preview, a plain-text email client. It is
	 * snapshotted at queue time so a retry shows what the alert saw, not what
	 * the metric has done since.
	 */
	readonly sparkline?: string | null
	/**
	 * Public URL of this notification's chart image, or absent when there was no
	 * series to draw or the deployment has no share HMAC key.
	 *
	 * Signed and window-pinned (see `alertChartId`), so it renders the same
	 * picture forever. Providers that can show an image use it; the sparkline
	 * stays regardless, because an image block does not reach a lock screen.
	 */
	readonly chartUrl?: string | null
	/** The sender's own words for a chat card, in place of the generic title, summary and fields. */
	readonly card?: AlertCard | null
}

export interface DispatchResult {
	readonly providerMessage: string
	readonly providerReference: string | null
	readonly responseCode: number | null
	/** The destination chose to send nothing (a switch is off, or the event is not one it takes). */
	readonly skipped?: true
}

/** The status a delivery records for a send that returned: a skip is not a success. */
export const deliveredStatus = (result: DispatchResult): "success" | "skipped" =>
	result.skipped === true ? "skipped" : "success"
