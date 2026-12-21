import { cloudflareDatasetUnavailable } from "@maple/domain/cloudflare-analytics"
import { Number as Num, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import type {
	IntegrationEntry,
	IntegrationInventory,
	IntegrationResource,
} from "@maple/domain/integration-inventory"
import type { AuditAffectedEntity } from "@maple/domain/setup-audit"
import {
	PLANETSCALE_NO_ORGANIZATION_PROBLEM,
	summarizeResources,
} from "@maple/backend-integrations/integration-inventory"
import type { AuditAlertDestination, AuditAlertRuleState, AuditCheck } from "./types"
import { AUDIT_AFFECTED_LIMIT, PASS, briefError, conj, fail, formatAgo, plural, spanKeySet } from "./helpers"

/** Floor for how old an enabled rule's scheduler claim may get before it counts as stalled. */
const RULE_SCHEDULE_STALE_FLOOR_MS = Num.multiply(30, 60_000)
/** A claim older than this has missed at least one full interval, not just a slow tick. */
const ruleScheduleStaleMs = (intervalMinutes: number): number =>
	Num.ReducerMax.combine(
		RULE_SCHEDULE_STALE_FLOOR_MS,
		Num.multiply(Num.multiply(2, intervalMinutes), 60_000),
	)
/** Grace period before a never-scheduled rule counts as broken rather than brand new. */
const RULE_NEVER_SCHEDULED_GRACE_MS = Num.multiply(Num.multiply(2, 60), 60_000)

/**
 * A failure streak worth reporting on an enabled destination: one short of the 3 at which
 * `AlertsService` turns it off, so a single transient failure stays quiet.
 */
const DESTINATION_FAILING_STREAK = 2

/** Off because Maple turned it off (failed deliveries, last recipient left), not an admin. */
const isAutoDisabled = (destination: AuditAlertDestination): boolean =>
	!destination.enabled && destination.disabledAt !== null

/** Why a destination is not delivering, or null when nothing says it is broken. */
const destinationFailureNote = (destination: AuditAlertDestination, now: number): string | null => {
	if (isAutoDisabled(destination)) {
		const reason =
			destination.disabledReason === null ? "" : `: ${briefError(destination.disabledReason)}`
		return `turned off by Maple ${formatAgo(Num.subtract(now, destination.disabledAt ?? now))} ago${reason}`
	}
	if (!destination.enabled) return null
	if (destination.consecutiveFailures >= DESTINATION_FAILING_STREAK) {
		const test =
			destination.lastTestError === null ? "" : `; last test: ${briefError(destination.lastTestError)}`
		return `${plural(destination.consecutiveFailures, "delivery", "deliveries")} in a row failed${test}`
	}
	return destination.lastTestError === null
		? null
		: `last test failed: ${briefError(destination.lastTestError)}`
}

export const alertingChecks: ReadonlyArray<AuditCheck> = [
	{
		id: "CFG-ALERT-01",
		category: "alerting",
		title: "At least one notification destination is enabled",
		severity: "critical",
		fixHint: "Add a destination in Alerts → Routing (Slack, PagerDuty, webhook, email, …).",
		evaluate: ({ config }) =>
			Arr.some(config.alertDestinations, (destination) => destination.enabled)
				? PASS
				: fail(
						"No enabled notification destinations. Alert rules, error notifications and escalations all deliver through destinations, so every notification is silently dropped.",
					),
	},
	{
		id: "CFG-ALERT-02",
		category: "alerting",
		title: "At least one alert rule is defined",
		severity: "warn",
		fixHint:
			"Create a rule in Alerts → Rules, starting with error rate or p95 latency on your busiest service.",
		evaluate: ({ config }) => {
			if (Arr.some(config.alertRules, (rule) => rule.enabled)) return PASS
			// A missing settings row means the detector is on — see the schema comment on
			// anomaly_detector_settings.
			const anomalyOn = config.anomalyDetector === null || config.anomalyDetector.enabled
			return fail(
				anomalyOn
					? "No enabled alert rules. Anomaly detection is on and will catch sudden shifts, but it can't enforce the thresholds your SLOs actually care about."
					: "No enabled alert rules, and anomaly detection is also disabled. Nothing will notify you when a service degrades.",
			)
		},
	},
	{
		id: "CFG-ALERT-03",
		category: "alerting",
		title: "Every enabled alert rule routes somewhere",
		severity: "critical",
		fixHint:
			"Open each rule and pick at least one enabled destination or an escalation chain under Notifications. A destination Maple turned off after failed deliveries needs its config fixed and re-enabling in Alerts → Routing.",
		evaluate: ({ config }) => {
			const destinationsById = new Map(Arr.map(config.alertDestinations, (d) => [d.id, d] as const))
			const enabledRules = Arr.filter(config.alertRules, (rule) => rule.enabled)
			const broken = Arr.flatMap(enabledRules, (rule): Array<AuditAffectedEntity> => {
				// An escalation chain pages its own targets (people, schedules), so the rule reaches someone.
				if (rule.escalationChainIds.length > 0) return []
				const selected = Arr.flatMap(rule.destinationIds, (id) =>
					Arr.fromNullishOr(destinationsById.get(id)),
				)
				if (Arr.some(selected, (d) => d.enabled)) return []
				const autoDisabled = Arr.filter(selected, isAutoDisabled)
				const note =
					rule.destinationIds.length === 0
						? "no destinations selected"
						: autoDisabled.length > 0
							? `every selected destination is off; Maple turned off ${Arr.join(
									Arr.map(autoDisabled, (d) =>
										d.disabledReason === null
											? d.name
											: `${d.name} (${briefError(d.disabledReason)})`,
									),
									", ",
								)}`
							: "every selected destination is disabled or deleted"
				return [{ kind: "alert_rule", id: rule.id, name: rule.name, note }]
			})
			return broken.length === 0
				? PASS
				: fail(
						`${plural(broken.length, "enabled alert rule")} will evaluate and breach but deliver to nobody.`,
						broken,
					)
		},
	},
	{
		id: "CFG-ALERT-04",
		category: "alerting",
		title: "Notification destinations are delivering",
		severity: "warn",
		fixHint:
			"Open the destination in Alerts → Routing, fix its URL, token or channel, then send a test; saving the fix turns an auto-disabled destination back on.",
		evaluate: ({ config, now }) => {
			const failing = Arr.flatMap(
				config.alertDestinations,
				(destination): Array<AuditAffectedEntity> => {
					const note = destinationFailureNote(destination, now)
					return note === null
						? []
						: [{ kind: "alert_destination", id: destination.id, name: destination.name, note }]
				},
			)
			return failing.length === 0
				? PASS
				: fail(
						`${plural(failing.length, "destination")} ${conj(failing.length, "is", "are")} failing to deliver, or ${conj(failing.length, "was", "were")} turned off by Maple.`,
						failing,
					)
		},
	},
	{
		id: "CFG-ALERT-05",
		category: "alerting",
		title: "Enabled alert rules are actually being evaluated",
		severity: "critical",
		fixHint:
			"Check the rule's query and filters; a rule that never evaluates cannot fire regardless of its threshold.",
		evaluate: ({ config, now }) => {
			const statesByRule = new Map<string, AuditAlertRuleState[]>()
			for (const state of config.alertRuleStates) {
				const bucket = statesByRule.get(state.ruleId)
				if (bucket) bucket.push(state)
				else statesByRule.set(state.ruleId, [state])
			}

			const enabledRules = Arr.filter(config.alertRules, (rule) => rule.enabled)
			const stalled = Arr.flatMap(enabledRules, (rule) => {
				const states = statesByRule.get(rule.id) ?? []
				const errored = Option.getOrUndefined(
					Arr.findFirst(states, (state) => state.lastError !== null),
				)
				if (errored?.lastError != null) {
					return [
						{
							kind: "alert_rule" as const,
							id: rule.id,
							name: rule.name,
							note: `evaluation error: ${briefError(errored.lastError)}`,
						},
					]
				}
				if (rule.lastScheduledAt === null) {
					return Num.subtract(now, rule.createdAt) > RULE_NEVER_SCHEDULED_GRACE_MS
						? [
								{
									kind: "alert_rule" as const,
									id: rule.id,
									name: rule.name,
									note: "never evaluated",
								},
							]
						: []
				}
				// The scheduler claims a rule once per its effective interval (1 to 60 minutes, picked or
				// slowed), so a claim older than two intervals means it fell out of the rotation.
				const age = Num.subtract(now, rule.lastScheduledAt)
				return age > ruleScheduleStaleMs(rule.evaluationIntervalMinutes)
					? [
							{
								kind: "alert_rule" as const,
								id: rule.id,
								name: rule.name,
								note: `last evaluated ${formatAgo(age)} ago`,
							},
						]
					: []
			})

			return stalled.length === 0
				? PASS
				: fail(
						`${plural(stalled.length, "enabled alert rule")} ${conj(stalled.length, "is", "are")} not evaluating cleanly, so ${conj(stalled.length, "it", "they")} cannot fire.`,
						stalled,
					)
		},
	},
]

export const notificationChecks: ReadonlyArray<AuditCheck> = [
	{
		id: "CFG-NOTIF-01",
		category: "notifications",
		title: "New errors notify someone",
		severity: "critical",
		fixHint:
			"Ask Maple's AI assistant to send error notifications to one of the enabled destinations listed in Alerts → Routing.",
		evaluate: ({ config }) => {
			// A missing row means Maple's defaults apply: enabled, but with an empty destination list —
			// which still routes nowhere, so the second arm below catches it.
			const policy = config.errorNotificationPolicy ?? { enabled: true, destinationIds: [] }
			if (!policy.enabled) {
				return fail(
					"Error notifications are turned off — new and regressed errors will surface in the dashboard only.",
				)
			}
			const deliverable = new Set(
				Arr.map(
					Arr.filter(config.alertDestinations, (d) => d.enabled),
					(d) => d.id,
				),
			)
			if (Arr.some(policy.destinationIds, (id) => deliverable.has(id))) return PASS
			return fail(
				policy.destinationIds.length === 0
					? "Error notifications are enabled but no destination is selected, so nothing is delivered."
					: "Every destination selected for error notifications is disabled or deleted.",
			)
		},
	},
	{
		id: "CFG-ANOM-01",
		category: "notifications",
		title: "Anomaly detection is enabled",
		severity: "info",
		fixHint:
			"There is no in-app switch yet: an org admin turns it back on through the Maple API's anomaly settings endpoint, which brings back baseline-relative alerts without writing rules.",
		evaluate: ({ config }) =>
			// Only an explicit opt-out counts; a missing row means the zero-config default (enabled).
			config.anomalyDetector !== null && !config.anomalyDetector.enabled
				? fail(
						"Anomaly detection is explicitly disabled — Maple will not flag sudden shifts in latency, throughput or error volume.",
					)
				: PASS,
	},
	{
		id: "CFG-DASH-01",
		category: "notifications",
		title: "At least one dashboard exists",
		severity: "info",
		fixHint:
			"Create one from Dashboards, or ask Maple's AI assistant to build one from your busiest service's operations.",
		evaluate: ({ config }) =>
			config.dashboardCount > 0
				? PASS
				: fail(
						"No dashboards yet. Service views cover a lot, but a dashboard is how you put your own metrics side by side.",
					),
	},
]

export const ingestionChecks: ReadonlyArray<AuditCheck> = [
	{
		id: "CFG-SAMP-01",
		category: "ingestion",
		title: "Trace sampling is understood",
		severity: "info",
		fixHint:
			"Span counts and throughput are scaled estimates while sampling is on. Nothing to fix if this is intentional.",
		evaluate: ({ config }) => {
			const policy = config.samplingPolicy
			if (policy === null || policy.traceSampleRatio >= 1) return PASS
			const percent = Num.divideUnsafe(Num.round(Num.multiply(policy.traceSampleRatio, 1000), 0), 10)
			const kept = policy.alwaysKeepErrorSpans
				? "Error spans are always kept."
				: "Error spans are sampled at the same rate — errors can be missed entirely."
			return fail(
				`The ingest gateway keeps ${percent}% of traces. Span counts and throughput are extrapolated, not exact. ${kept}`,
			)
		},
	},
	{
		id: "CFG-ATTR-01",
		category: "attributes",
		title: "No open instrumentation recommendations",
		severity: "warn",
		fixHint:
			"Settings → Ingestion → Recommended mappings: apply the renames or dismiss the ones you don't plan to act on.",
		evaluate: ({ config }) =>
			config.openRecommendationCount === 0
				? PASS
				: fail(
						`${plural(config.openRecommendationCount, "open instrumentation recommendation")} — deprecated or non-conforming attribute keys detected in your live spans.`,
					),
	},
	{
		id: "CFG-MAP-01",
		category: "attributes",
		title: "Every attribute mapping still matches live telemetry",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Delete the mapping, or fix its source key — it is dead configuration that will mislead the next reader.",
		evaluate: ({ config, warehouse }) => {
			if (!warehouse) return PASS
			const present = spanKeySet(warehouse)
			const dead = Arr.map(
				Arr.filter(
					config.attributeMappings,
					(mapping) =>
						mapping.enabled &&
						mapping.sourceContext === "span" &&
						!present.has(mapping.sourceKey) &&
						// A working move deletes its source, so the target arriving means it runs.
						!(mapping.operation === "move" && present.has(mapping.targetKey)),
				),
				(mapping) => ({
					kind: "attribute_mapping" as const,
					id: mapping.id,
					name: mapping.name,
					note: `${mapping.sourceKey} no longer arrives`,
				}),
			)
			return dead.length === 0
				? PASS
				: fail(
						`${plural(dead.length, "enabled attribute mapping")} references a key that has not arrived in the last ${warehouse.lookbackHours}h.`,
						dead,
					)
		},
	},
	{
		id: "CFG-MAP-02",
		category: "attributes",
		title: "No attribute mapping is a silent no-op",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Stop emitting the source key at the SDK — the mapping cannot merge two keys, so it will never run.",
		evaluate: ({ config, warehouse, now }) => {
			if (!warehouse) return PASS
			const present = spanKeySet(warehouse)
			const lookbackMs = Num.multiply(Num.multiply(Num.multiply(warehouse.lookbackHours, 60), 60), 1000)
			// Stored spans are post-mapping, so a working mapping's target is always present. Only a
			// span move is decidable: it deletes its source, so a surviving source means it was skipped
			// because the target already arrived (`apply_attribute_mappings` never overwrites).
			const noop = Arr.map(
				Arr.filter(
					config.attributeMappings,
					(mapping) =>
						mapping.enabled &&
						mapping.sourceContext === "span" &&
						mapping.operation === "move" &&
						// Spans from before the mapping changed still carry the source key.
						Num.subtract(now, mapping.updatedAt) > lookbackMs &&
						present.has(mapping.sourceKey) &&
						present.has(mapping.targetKey),
				),
				(mapping) => ({
					kind: "attribute_mapping" as const,
					id: mapping.id,
					name: mapping.name,
					note: `${mapping.targetKey} already arrives natively`,
				}),
			)
			return noop.length === 0
				? PASS
				: fail(
						`${plural(noop.length, "enabled attribute mapping")} can never fire — the target key is already present on incoming spans, and mappings never overwrite an existing value.`,
						noop,
					)
		},
	},
]

export const platformChecks: ReadonlyArray<AuditCheck> = [
	{
		id: "CFG-BYOC-01",
		category: "data_platform",
		title: "Bring-your-own ClickHouse is reachable",
		severity: "critical",
		fixHint:
			"Settings → Data platform: re-test the connection. Credentials, network policy and cluster health are the usual causes.",
		evaluate: ({ config }) => {
			const clickhouse = config.clickhouse
			if (clickhouse === null || clickhouse.syncStatus !== "error") return PASS
			return fail(
				`Your ClickHouse connection is in an error state${clickhouse.lastSyncError ? `: ${briefError(clickhouse.lastSyncError)}` : "."} Queries and ingest both depend on it.`,
			)
		},
	},
	{
		id: "CFG-BYOC-02",
		category: "data_platform",
		title: "Bring-your-own ClickHouse schema is up to date",
		severity: "warn",
		fixHint:
			"Settings → Data platform → Apply schema. Newer Maple features query tables the older schema doesn't have.",
		evaluate: ({ config }) => {
			const clickhouse = config.clickhouse
			if (clickhouse === null) return PASS
			if (clickhouse.schemaVersion === clickhouse.expectedSchemaVersion) return PASS
			// Rows written by older code stored a project revision hash here rather than a migration
			// version. Abbreviate it — a 64-character hash in a finding sentence tells nobody anything.
			const applied = clickhouse.schemaVersion
			const shown =
				applied === null
					? "an unrecognized version"
					: applied.length > 12
						? `an unrecognized version (${Str.slice(0, 8)(applied)}…)`
						: `schema ${applied}`
			return fail(
				`Your cluster reports ${shown}; Maple expects schema ${clickhouse.expectedSchemaVersion}.`,
			)
		},
	},
]

/** A source failing with no success for this long has lost data, not just lagged: critical. */
const DATA_LOSS_HOURS = 24

const losingData = (lastSuccessAt: number | null, now: number): boolean =>
	lastSuccessAt !== null &&
	Num.subtract(now, lastSuccessAt) > Num.multiply(Num.multiply(DATA_LOSS_HOURS, 60), 60_000)

/** A connection younger than this is still on its first polls, so "pending" is not a problem yet. */
const INTEGRATION_PENDING_GRACE_MS = Num.multiply(60, 60_000)

const inventoryEntry = (
	inventory: IntegrationInventory | undefined,
	provider: IntegrationEntry["provider"],
): IntegrationEntry | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(inventory), (inventory) =>
			Option.getOrUndefined(
				Arr.findFirst(inventory.integrations, (integration) => integration.provider === provider),
			),
		),
	)

/**
 * The provider-wide problem (a pending setup step, a missing permission, a rejected token), or null
 * when the entry's problem only summarizes its resources. A revoked OAuth grant is CFG-INTEG-01's.
 */
const providerProblem = (entry: IntegrationEntry): string | null => {
	if (entry.status === "disconnected" && entry.provider !== "railway" && entry.provider !== "vercel")
		return null
	return entry.problem !== null && entry.problem !== summarizeResources(entry.resources)
		? entry.problem
		: null
}

/** What a resource's status means, in words; `resource.note` is metadata, never the error. */
const resourceNote = (resource: IntegrationResource, now: number): string => {
	switch (resource.status) {
		case "failing":
			return briefError(resource.lastError ?? "last poll failed")
		case "stale":
			return resource.lastSuccessAt === null
				? "no successful update yet"
				: `no successful update for ${formatAgo(Num.subtract(now, resource.lastSuccessAt))}`
		case "pending":
			return "never polled successfully yet"
		case "paused":
			return "paused"
		case "disconnected":
			return briefError(resource.lastError ?? "disconnected")
		case "healthy":
			return "healthy"
	}
}

/** One provider's problems from the inventory: its own condition first, then each unhealthy resource. */
const inventoryFindings = (
	inventory: IntegrationInventory | undefined,
	provider: IntegrationEntry["provider"],
	now: number,
	only?: { readonly kinds: ReadonlySet<string>; readonly failingOnly: boolean },
): ReadonlyArray<AuditAffectedEntity> => {
	const entry = inventoryEntry(inventory, provider)
	if (entry === undefined) return []
	const settling =
		entry.connectedAt !== null && Num.subtract(now, entry.connectedAt) < INTEGRATION_PENDING_GRACE_MS
	const resources = Arr.map(
		Arr.filter(
			entry.resources,
			(resource) =>
				(only?.failingOnly ? resource.status === "failing" : resource.status !== "healthy") &&
				!(resource.status === "pending" && settling) &&
				(only === undefined || only.kinds.has(resource.kind)),
		),
		(resource) => ({
			kind: "integration" as const,
			name: `${resource.kind} ${resource.name}`,
			note: resourceNote(resource, now),
		}),
	)
	const problem = only === undefined ? providerProblem(entry) : null
	const own =
		problem !== null && !(entry.status === "pending" && settling)
			? [{ kind: "integration" as const, name: provider, note: briefError(problem) }]
			: []
	return [...own, ...resources]
}

/** True when a provider's failing or stale resource has had no success for over a day. */
const inventoryLosingData = (
	inventory: IntegrationInventory | undefined,
	provider: IntegrationEntry["provider"],
	now: number,
	kinds?: ReadonlySet<string>,
): boolean =>
	Arr.some(
		inventoryEntry(inventory, provider)?.resources ?? [],
		(resource) =>
			(resource.status === "failing" || resource.status === "stale") &&
			(kinds === undefined || kinds.has(resource.kind)) &&
			losingData(resource.lastSuccessAt, now),
	)

const dataLossSeverity = (losing: boolean) => (losing ? { severity: "critical" as const } : undefined)

/** The PlanetScale fix that matches what is actually wrong. */
const planetscaleFixHint = (entry: IntegrationEntry | undefined): string => {
	const problem = entry === undefined ? null : providerProblem(entry)
	if (problem === PLANETSCALE_NO_ORGANIZATION_PROBLEM) {
		return "Sources → PlanetScale: pick the PlanetScale organization Maple should monitor."
	}
	if (problem !== null && entry?.status !== "pending") {
		return "Sources → PlanetScale: reconnect PlanetScale and grant every permission it asks for."
	}
	return "Maple retries PlanetScale polls on its own. If a database stays failing or stale, check that the connected PlanetScale account can still read it, then reconnect in Sources."
}

export const integrationChecks: ReadonlyArray<AuditCheck> = [
	{
		id: "CFG-INTEG-01",
		category: "integrations",
		title: "No integration connection has been revoked",
		severity: "warn",
		fixHint:
			"Reconnect the integration — a revoked grant makes its poller skip silently, with no other surface.",
		evaluate: ({ config }) => {
			const revoked = Arr.map(
				Arr.filter(config.integrations, (integration) => integration.revokedAt !== null),
				(integration) => ({
					kind: "integration" as const,
					name: integration.provider,
					note: "access revoked — reconnect required",
				}),
			)
			return revoked.length === 0
				? PASS
				: fail(
						`${plural(revoked.length, "integration")} lost access. ${conj(revoked.length, "Its", "Their")} data stopped arriving when the grant was revoked.`,
						revoked,
					)
		},
	},
	{
		id: "CFG-INTEG-02",
		category: "integrations",
		title: "Cloudflare analytics collection is succeeding",
		severity: "warn",
		fixHint:
			"A permission error means the token lacks a scope: reconnect Cloudflare in Sources and grant Analytics and Firewall read access. A 5xx from Cloudflare is retried every few minutes; reconnect if it lasts more than a few hours.",
		evaluate: ({ config, now }) => {
			// A dataset whose settings mark it unavailable (the plan does not include it)
			// is not collected on purpose: keep it visible as unavailable rather than reporting its
			// silence as a failure.
			const unavailable = Arr.filter(config.cloudflareAnalytics, (state) =>
				cloudflareDatasetUnavailable(state.settingsJson),
			)
			// An error is current only when no success landed after it; older ones were recovered from.
			const failing = Arr.filter(
				config.cloudflareAnalytics,
				(state) =>
					!cloudflareDatasetUnavailable(state.settingsJson) &&
					state.lastErrorAt !== null &&
					state.lastErrorAt > (state.lastSuccessAt ?? 0),
			)
			// One poll failure is stamped on every dataset of a connection at once, so group by dataset
			// and message rather than listing each zone.
			const groups = Arr.groupBy(failing, (state) => `${state.dataset}\x00${state.lastError ?? ""}`)
			const losingCount = Arr.filter(failing, (state) => losingData(state.lastSuccessAt, now)).length
			const losing = losingCount > 0
			const affected = Arr.map(Rec.values(groups), (group): AuditAffectedEntity => {
				const first = Arr.headNonEmpty(group)
				const zones = Arr.filter(group, (state) => state.zoneName !== null)
				const name =
					group.length === 1
						? first.zoneName
							? `${first.dataset} · ${first.zoneName}`
							: first.dataset
						: zones.length === group.length
							? `${first.dataset} on ${group.length} zones`
							: `${first.dataset} (${group.length})`
				const lastErrorAt = Arr.reduce(group, 0, (latest, state) =>
					Num.ReducerMax.combine(latest, state.lastErrorAt ?? 0),
				)
				const lastSuccessAt = Arr.reduce(group, 0, (latest, state) =>
					Num.ReducerMax.combine(latest, state.lastSuccessAt ?? 0),
				)
				const success =
					lastSuccessAt === 0
						? "never succeeded"
						: `last success ${formatAgo(Num.subtract(now, lastSuccessAt))} ago`
				const error = `${briefError(first.lastError ?? "last poll failed")} (${formatAgo(Num.subtract(now, lastErrorAt))} ago)`
				// Past the data-loss threshold the age of the gap is the finding, so it leads.
				return {
					kind: "integration",
					name,
					note: Arr.some(group, (state) => losingData(state.lastSuccessAt, now))
						? `${success}; ${error}`
						: `${error}, ${success}`,
				}
			})
			const unavailableEntities = Arr.map(unavailable, (state): AuditAffectedEntity => ({
				kind: "integration",
				name: state.zoneName ? `${state.dataset} · ${state.zoneName}` : state.dataset,
				note: state.zoneName
					? "unavailable: the zone's Cloudflare plan does not include this dataset"
					: "unavailable: your Cloudflare plan does not include this dataset",
			}))
			const capability =
				unavailable.length === 0
					? ""
					: ` ${plural(unavailable.length, "dataset")} not included in the Cloudflare plan.`
			if (affected.length === 0)
				return unavailable.length === 0
					? PASS
					: {
							status: "pass",
							detail: Str.trim(capability),
							affected: Arr.take(unavailableEntities, AUDIT_AFFECTED_LIMIT),
							affectedCount: unavailableEntities.length,
						}
			// The detail states the dataset count; affectedCount stays the row count v2 clients expect.
			return {
				...fail(
					`${plural(failing.length, "Cloudflare dataset")} ${conj(failing.length, "has", "have")} failed since ${conj(failing.length, "its", "their")} last successful poll${
						losing
							? `, ${losingCount === failing.length ? "all" : losingCount} for over ${DATA_LOSS_HOURS} hours, so that data is missing`
							: ""
					}.${capability}`,
					[...affected, ...unavailableEntities],
				),
				...(losing
					? {
							severity: "critical" as const,
							fixHint: `Cloudflare data has been missing for over ${DATA_LOSS_HOURS} hours: reconnect the Cloudflare integration in Sources now, granting Analytics and Firewall read access.`,
						}
					: undefined),
			}
		},
	},
	{
		id: "CFG-INTEG-03",
		category: "integrations",
		title: "Source repositories are syncing",
		severity: "warn",
		fixHint:
			"Re-check the repository's installation in Sources; commit linking and release markers depend on it.",
		evaluate: ({ config }) => {
			const failing = Arr.map(
				Arr.filter(config.vcsRepositories, (repository) => repository.syncStatus === "error"),
				(repository) => ({
					kind: "repository" as const,
					id: repository.id,
					name: repository.fullName,
					note: briefError(repository.lastSyncError ?? "sync failed"),
				}),
			)
			return failing.length === 0
				? PASS
				: fail(
						`${plural(failing.length, "repository", "repositories")} failed to sync — release markers and commit context will be stale.`,
						failing,
					)
		},
	},
	{
		id: "CFG-INTEG-04",
		category: "integrations",
		title: "Railway metrics are being collected",
		severity: "warn",
		fixHint:
			"Sources → Railway: save a new API token if Railway rejected it; a stale environment usually means the token lost access to its project.",
		evaluate: ({ config, now }) => {
			const affected = inventoryFindings(config.integrationInventory, "railway", now)
			return affected.length === 0
				? PASS
				: {
						...fail(
							`Railway collection has ${plural(affected.length, "problem")}: charts for the affected environments stop at the last successful poll.`,
							affected,
						),
						...dataLossSeverity(inventoryLosingData(config.integrationInventory, "railway", now)),
					}
		},
	},
	{
		id: "CFG-INTEG-05",
		category: "integrations",
		title: "PlanetScale is fully set up and polling",
		severity: "warn",
		fixHint:
			"Sources → PlanetScale: finish setup or reconnect, as each problem describes; Maple retries failed polls on its own.",
		evaluate: ({ config, now }) => {
			const affected = inventoryFindings(config.integrationInventory, "planetscale", now)
			if (affected.length === 0) return PASS
			return {
				...fail(
					`PlanetScale has ${plural(affected.length, "problem")}: database metrics, inventory or deploy requests are incomplete.`,
					affected,
				),
				fixHint: planetscaleFixHint(inventoryEntry(config.integrationInventory, "planetscale")),
				...dataLossSeverity(inventoryLosingData(config.integrationInventory, "planetscale", now)),
			}
		},
	},
	{
		id: "CFG-INTEG-06",
		category: "integrations",
		title: "Cloudflare Logpush jobs are delivering",
		severity: "warn",
		fixHint:
			"Check the Logpush job in the Cloudflare dashboard; its destination must be Maple's Logpush endpoint.",
		evaluate: ({ config, now }) => {
			const kinds = new Set(["logpush"])
			const affected = inventoryFindings(config.integrationInventory, "cloudflare", now, {
				kinds,
				failingOnly: true,
			})
			return affected.length === 0
				? PASS
				: {
						...fail(`${plural(affected.length, "Logpush job")} reported an error.`, affected),
						...dataLossSeverity(
							inventoryLosingData(config.integrationInventory, "cloudflare", now, kinds),
						),
					}
		},
	},
	{
		id: "CFG-INTEG-07",
		category: "integrations",
		title: "Vercel drains are forwarding",
		severity: "warn",
		fixHint:
			"Settings → Integrations → Vercel: save a new access token if Vercel rejected it; a missing or errored drain is re-created on the next sync, and drains need a Pro or Enterprise team (Speed Insights needs Speed Insights Plus on the project, the audit log an Enterprise team).",
		evaluate: ({ config, now }) => {
			const affected = inventoryFindings(config.integrationInventory, "vercel", now)
			return affected.length === 0
				? PASS
				: fail(
						`Vercel has ${plural(affected.length, "problem")}: telemetry from the affected drains is not arriving.`,
						affected,
					)
		},
	},
	{
		id: "CFG-SCRAPE-01",
		category: "integrations",
		title: "Prometheus scrape targets are reachable",
		severity: "warn",
		fixHint: "Verify the target URL and credentials in Sources → Prometheus.",
		evaluate: ({ config }) => {
			const failing = Arr.map(
				Arr.filter(
					config.scrapeTargets,
					(target) => target.enabled && target.lastScrapeError !== null,
				),
				(target) => ({
					kind: "scrape_target" as const,
					id: target.id,
					name: target.name,
					note: briefError(target.lastScrapeError ?? "scrape failed"),
				}),
			)
			return failing.length === 0
				? PASS
				: fail(
						`${plural(failing.length, "scrape target")} failed ${conj(failing.length, "its", "their")} last scrape.`,
						failing,
					)
		},
	},
]
