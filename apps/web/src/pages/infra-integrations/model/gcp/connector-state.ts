// Google Cloud connector rules shared by the card, the hub and the Infrastructure page: what
// each capability is doing, what a connection asks of its owner, what a change to its configuration
// does and when, and the add form's validation.
import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"
import { V2GcpCreateConnectorRequest, type V2GcpConnector } from "@maple/domain/http/v2"
import { GcpProjectId, GcpResourceNumber, type GcpLogRuntime, type GcpScopeType } from "@maple/primitives"
import { parseWarehouseDateTime } from "@maple/query-client/datetime"
import type { Tone } from "@maple/ui/lib/tone"

const MINUTE_MS = 60_000

/** A log or read this recent proves the setup is in place, whatever the script reported. */
const FRESH_MS = Num.multiply(15, MINUTE_MS)

/** Past this without a log, the detail turns to "no logs in 24 hours". */
const IDLE_LOG_MS = Num.multiply(Num.multiply(24, 60), MINUTE_MS)

/** A confirmed sink that stays silent this long gets a test command. */
const OVERDUE_LOG_MS = Num.multiply(20, MINUTE_MS)

/** Confirmed access that stays unread this long stops promising the first read. */
const OVERDUE_READ_MS = Num.multiply(15, MINUTE_MS)

/** Two missed reads: an error with nothing read since means the reads fail. */
const FAILED_READ_MS = Num.multiply(10, MINUTE_MS)

/** Six missed reads: the numbers on screen are no longer current. */
const STALE_READ_MS = Num.multiply(30, MINUTE_MS)

/** A new grant needs up to two minutes to work and the first read follows about five minutes later. */
const GRANT_GRACE_MS = Num.multiply(10, MINUTE_MS)

/** A run's sections report seconds apart. A report this recent is a run that may still be going. */
const RUNNING_MS = Num.multiply(2, MINUTE_MS)

/** A script run takes about a minute. Past this the setup panel says what to check. */
const SCRIPT_OVERDUE_MS = Num.multiply(5, MINUTE_MS)

const ageMs = (iso: string | null, nowMs: number) =>
	iso === null ? Number.POSITIVE_INFINITY : Num.subtract(nowMs, parseWarehouseDateTime(iso))

/**
 * Whether the script still has to set a switched-on capability up: a run reported it removed, or
 * no run reported and nothing recent arrived. Recent data stands in for a report that never
 * reached Maple, but not against one that did.
 */
const needsSetup = (applied: boolean | null, lastDataAgeMs: number) =>
	applied === false || (applied === null && lastDataAgeMs > FRESH_MS)

/**
 * What a capability that needs setup says. A run's sections report one after the other, so no
 * report on this one right after a report on the other means the script is still working.
 */
const setupKind = (
	applied: boolean | null,
	reportedAt: string | null,
	nowMs: number,
): "setup-pending" | "setup-running" =>
	applied === null && ageMs(reportedAt, nowMs) < RUNNING_MS ? "setup-running" : "setup-pending"

type GcpLogState =
	/** `stillSetUp`: the sink still forwards, because the script has not run since the switch. */
	| { readonly kind: "off"; readonly stillSetUp: boolean }
	/** Maple rejected the most recent push. Earlier pushes may have been accepted. */
	| { readonly kind: "failing"; readonly error: string; readonly lastLogReceivedAt: string | null }
	/** The setup script has not set log forwarding up, as far as Maple knows, or is doing so now. */
	| { readonly kind: "setup-pending" | "setup-running" }
	/** The script reported, and no entry has arrived yet. `overdue` after 20 minutes. */
	| { readonly kind: "waiting"; readonly reportedAt: string | null; readonly overdue: boolean }
	| { readonly kind: "idle"; readonly lastLogReceivedAt: string }
	| { readonly kind: "receiving"; readonly lastLogReceivedAt: string }

type LogFields = Pick<
	V2GcpConnector,
	"logs_enabled" | "last_log_received_at" | "last_log_error" | "applied_logs_enabled" | "setup_reported_at"
>

export function gcpLogState(connector: LogFields, nowMs: number): GcpLogState {
	const applied = connector.applied_logs_enabled === true
	if (!connector.logs_enabled) return { kind: "off", stillSetUp: applied }
	const lastLogReceivedAt = connector.last_log_received_at
	if (connector.last_log_error !== null) {
		return { kind: "failing", error: connector.last_log_error, lastLogReceivedAt }
	}
	const age = ageMs(lastLogReceivedAt, nowMs)
	if (needsSetup(connector.applied_logs_enabled, age)) {
		return { kind: setupKind(connector.applied_logs_enabled, connector.setup_reported_at, nowMs) }
	}
	if (lastLogReceivedAt === null) {
		const reportedAt = connector.setup_reported_at
		return { kind: "waiting", reportedAt, overdue: ageMs(reportedAt, nowMs) > OVERDUE_LOG_MS }
	}
	return { kind: age > IDLE_LOG_MS ? "idle" : "receiving", lastLogReceivedAt }
}

type GcpMetricsState =
	/** `stillSetUp`: the read-only service account still exists in Google Cloud. */
	| { readonly kind: "off"; readonly stillSetUp: boolean }
	| { readonly kind: "setup-pending" | "setup-running" }
	/** The script reported, and the first read after it has not landed. `overdue` after 15 minutes. */
	| { readonly kind: "waiting"; readonly reportedAt: string | null; readonly overdue: boolean }
	/** Reads fail: nothing was read in the last two polls. */
	| { readonly kind: "failing"; readonly error: string; readonly lastMetricsReceivedAt: string | null }
	/** A read arrived within the last two polls, but part of the metrics is missing. */
	| { readonly kind: "incomplete"; readonly error: string; readonly lastMetricsReceivedAt: string }
	/** No error, and no read for half an hour. */
	| { readonly kind: "stalled"; readonly lastMetricsReceivedAt: string }
	| {
			readonly kind: "receiving"
			readonly lastMetricsReceivedAt: string
			/** Projects found under a folder or organization; null for a project or before the first sync. */
			readonly projectCount: number | null
			/** Why the resource list is incomplete. Metrics are unaffected, so this is not a failure. */
			readonly resourcesError: string | null
	  }

type MetricsFields = Pick<
	V2GcpConnector,
	| "scope_type"
	| "metrics_enabled"
	| "last_metrics_received_at"
	| "last_metrics_error"
	| "discovered_project_count"
	| "last_resources_error"
	| "applied_metrics_enabled"
	| "setup_reported_at"
	| "created_at"
>

export function gcpMetricsState(connector: MetricsFields, nowMs: number): GcpMetricsState {
	const applied = connector.applied_metrics_enabled === true
	if (!connector.metrics_enabled) return { kind: "off", stillSetUp: applied }
	const lastMetricsReceivedAt = connector.last_metrics_received_at
	const error = connector.last_metrics_error
	const age = ageMs(lastMetricsReceivedAt, nowMs)
	// Before any setup the poller says it can't sign in: the expected start. A setup without the
	// script never reports, so once a new grant has had its grace the poller's error says what is missing.
	const reportedAt = connector.setup_reported_at
	if (
		connector.applied_metrics_enabled === null &&
		error !== null &&
		lastMetricsReceivedAt === null &&
		// From the connection's creation, or a run that reported since: its grant is new too.
		Num.ReducerMin.combine(ageMs(connector.created_at, nowMs), ageMs(reportedAt, nowMs)) > GRANT_GRACE_MS
	) {
		return { kind: "failing", error, lastMetricsReceivedAt }
	}
	if (needsSetup(connector.applied_metrics_enabled, age)) {
		return { kind: setupKind(connector.applied_metrics_enabled, reportedAt, nowMs) }
	}
	const reportedAge = ageMs(reportedAt, nowMs)
	const waiting = { kind: "waiting", reportedAt, overdue: reportedAge > OVERDUE_READ_MS } as const
	// A run just reported: what the poller said before its grant works counts for nothing yet.
	if (age > FAILED_READ_MS && reportedAge < GRANT_GRACE_MS) return waiting
	if (lastMetricsReceivedAt === null) {
		return error === null ? waiting : { kind: "failing", error, lastMetricsReceivedAt }
	}
	if (error !== null) {
		return { kind: age > FAILED_READ_MS ? "failing" : "incomplete", error, lastMetricsReceivedAt }
	}
	if (age > STALE_READ_MS) return { kind: "stalled", lastMetricsReceivedAt }
	return {
		kind: "receiving",
		lastMetricsReceivedAt,
		projectCount:
			connector.scope_type !== "project" && connector.discovered_project_count > 0
				? connector.discovered_project_count
				: null,
		resourcesError: connector.last_resources_error,
	}
}

/** A connection row's words, after "Logs" or "Metrics", for each state a capability that is on can be in. */
export const GCP_LOG_STATUS = {
	failing: { tone: "crit", label: "Rejected" },
	"setup-pending": { tone: "neutral", label: "Not set up" },
	"setup-running": { tone: "neutral", label: "Setup running" },
	waiting: { tone: "neutral", label: "Waiting for the first entry" },
	idle: { tone: "neutral", label: "Nothing in 24 hours" },
	receiving: { tone: "ok", label: "Receiving" },
} as const satisfies Record<Exclude<GcpLogState["kind"], "off">, { tone: Tone; label: string }>

export const GCP_METRICS_STATUS = {
	"setup-pending": { tone: "neutral", label: "Not set up" },
	"setup-running": { tone: "neutral", label: "Setup running" },
	waiting: { tone: "neutral", label: "Waiting for the first read" },
	failing: { tone: "crit", label: "Can't be read" },
	incomplete: { tone: "warn", label: "Incomplete" },
	stalled: { tone: "warn", label: "Stalled" },
	receiving: { tone: "ok", label: "Receiving" },
} as const satisfies Record<Exclude<GcpMetricsState["kind"], "off">, { tone: Tone; label: string }>

type ConnectorFields = LogFields & MetricsFields

/** No setup run reported and no data arrived: as far as Maple knows, nothing exists in Google Cloud. */
export const gcpNothingSeen = (connector: V2GcpConnector) =>
	connector.setup_reported_at === null &&
	connector.last_log_received_at === null &&
	connector.last_metrics_received_at === null &&
	connector.applied_logs_enabled !== true &&
	connector.applied_metrics_enabled !== true

/**
 * What still waits on a re-run of the setup script, for a connection whose configuration disagrees
 * with what a run reported: a sentence per capability, saying what goes on until then. A capability
 * no run has reported on is not in the list: that is setup, and while a first run is under way its
 * sections report one after the other.
 */
export const gcpPendingChanges = (connector: ConnectorFields, nowMs: number): ReadonlyArray<string> => {
	const log = gcpLogState(connector, nowMs)
	const metrics = gcpMetricsState(connector, nowMs)
	return Arr.filter(
		[
			log.kind === "setup-pending" && connector.applied_logs_enabled === false
				? "Log forwarding starts once the log sink exists in Google Cloud."
				: null,
			log.kind === "off" && log.stillSetUp
				? "Google Cloud keeps forwarding logs, billed by Google, until the log sink is removed."
				: null,
			metrics.kind === "setup-pending" && connector.applied_metrics_enabled === false
				? "Metrics and resources start once the read-only service account exists in Google Cloud."
				: null,
			metrics.kind === "off" && metrics.stillSetUp
				? "The read-only service account stays in Google Cloud until it is removed."
				: null,
		],
		(line) => line !== null,
	)
}

/** A connection's worst capability, worst first. */
type GcpConnectionState = "attention" | "changes-pending" | "setup-pending" | "waiting" | "healthy"

/**
 * Whether Google Cloud waits on the setup script, and for what: a change to what a run set up, or
 * the setup itself. Null when the configuration matches what the runs reported.
 */
export function gcpScriptNeeded(
	connector: ConnectorFields,
	nowMs: number,
): "changes-pending" | "setup-pending" | null {
	if (gcpPendingChanges(connector, nowMs).length > 0) return "changes-pending"
	const pending =
		gcpLogState(connector, nowMs).kind === "setup-pending" ||
		gcpMetricsState(connector, nowMs).kind === "setup-pending"
	return pending ? "setup-pending" : null
}

/** A run reported on one capability and not yet on the other: the script is still working. */
export const gcpSetupRunning = (connector: ConnectorFields, nowMs: number): boolean =>
	gcpLogState(connector, nowMs).kind === "setup-running" ||
	gcpMetricsState(connector, nowMs).kind === "setup-running"

export function gcpConnectionState(connector: ConnectorFields, nowMs: number): GcpConnectionState {
	const log = gcpLogState(connector, nowMs).kind
	const metrics = gcpMetricsState(connector, nowMs).kind
	if (log === "failing" || metrics === "failing" || metrics === "incomplete" || metrics === "stalled") {
		return "attention"
	}
	return (
		gcpScriptNeeded(connector, nowMs) ??
		(log === "waiting" || metrics === "waiting" || gcpSetupRunning(connector, nowMs)
			? "waiting"
			: "healthy")
	)
}

/**
 * Whether the setup panel's confirm step has waited long enough to say what to check. A connection
 * no run has reported on counts from its creation, so a reload does not start the wait over. After
 * a report the API has no time for the change, and the opening of the apply step stands in.
 */
export const gcpScriptOverdue = (
	connector: Pick<V2GcpConnector, "created_at" | "setup_reported_at">,
	openedAtMs: number,
	nowMs: number,
): boolean =>
	Num.subtract(
		nowMs,
		connector.setup_reported_at === null ? parseWarehouseDateTime(connector.created_at) : openedAtMs,
	) > SCRIPT_OVERDUE_MS

/** The page header and the hub row name a connection's state in these words. */
export const GCP_CONNECTION_LABEL = {
	attention: "Needs attention",
	"changes-pending": "Changes pending",
	"setup-pending": "Setup pending",
	waiting: "Waiting for data",
	healthy: "Healthy",
} as const satisfies Record<GcpConnectionState, string>

/** The states worst first: the order of a list of connections, and of what the page header names. */
export const GCP_STATE_ORDER = [
	"attention",
	"setup-pending",
	"changes-pending",
	"waiting",
	"healthy",
] as const satisfies ReadonlyArray<GcpConnectionState>

/** The worst state among several connections; healthy when there are none. */
export const gcpWorstState = (states: ReadonlyArray<GcpConnectionState>): GcpConnectionState =>
	Option.getOrElse(
		Arr.findFirst(GCP_STATE_ORDER, (state) => states.includes(state)),
		(): GcpConnectionState => "healthy",
	)

/**
 * The capabilities whose failure asks, in the API's words, for another run of the setup script.
 * The connection then offers that run once, however many failures ask for it.
 */
export function gcpRunAsked(connector: ConnectorFields, nowMs: number): ReadonlyArray<GcpCapability> {
	const log = gcpLogState(connector, nowMs)
	const metrics = gcpMetricsState(connector, nowMs)
	const asked: Array<GcpCapability> = []
	if (log.kind === "failing" && Str.includes("setup script")(log.error)) asked.push("logs")
	if (
		(metrics.kind === "failing" || metrics.kind === "incomplete") &&
		Str.includes("setup script")(metrics.error)
	) {
		asked.push("metrics")
	}
	return asked
}

export type GcpFlags = Pick<V2GcpConnector, "logs_enabled" | "metrics_enabled" | "security_enabled">

export type GcpCapability = "logs" | "metrics" | "security"

const FLAG_OF = {
	logs: "logs_enabled",
	metrics: "metrics_enabled",
	security: "security_enabled",
} as const satisfies Record<GcpCapability, keyof GcpFlags>

/**
 * Why a capability cannot be changed: it is the last one on, or the deployment cannot read
 * through a service account of its own, which metrics and security findings both need.
 */
export type GcpCollectLock = "last-on" | "metrics-unavailable"

/** The API refuses both of these, so the configuration disables the choice and says why. */
export function gcpCollectLock(
	flags: GcpFlags,
	capability: GcpCapability,
	metricsAvailable: boolean,
): GcpCollectLock | null {
	const on = flags[FLAG_OF[capability]]
	const othersOn = Arr.some(
		Arr.filter(["logs", "metrics", "security"] as const, (other) => other !== capability),
		(other) => flags[FLAG_OF[other]],
	)
	if (on) return othersOn ? null : "last-on"
	return capability !== "logs" && !metricsAvailable ? "metrics-unavailable" : null
}

/**
 * What saving a choice does, and when. Turning a capability off acts in Maple at once and in
 * Google Cloud when the script runs; turning it on does nothing until the script has run, unless
 * what it needs is still there from before.
 */
export type GcpDraftEffect = "starts-after-script" | "resumes-now" | "stops-now" | "removed-by-script"

export function gcpDraftEffect(
	connector: ConnectorFields & Pick<V2GcpConnector, "security_enabled">,
	capability: GcpCapability,
	draft: boolean,
): GcpDraftEffect | null {
	// No run reports on security findings: what is on stands for what was set up.
	if (capability === "security") {
		const wanted = connector.security_enabled
		if (draft) return wanted ? null : "starts-after-script"
		return wanted ? "stops-now" : null
	}
	const logs = capability === "logs"
	const wanted = logs ? connector.logs_enabled : connector.metrics_enabled
	const applied = logs ? connector.applied_logs_enabled : connector.applied_metrics_enabled
	const lastAt = logs ? connector.last_log_received_at : connector.last_metrics_received_at
	// Data that arrived stands in for a report that never reached Maple.
	const setUp = applied === true || (applied === null && lastAt !== null)
	if (draft) return setUp ? (wanted ? null : "resumes-now") : "starts-after-script"
	return setUp ? (wanted ? "stops-now" : "removed-by-script") : null
}

/**
 * A failure in the API's words, cut for display and not reworded: the first sentence, the
 * sentences that say what to do, and what Google answered, which closes the message in brackets.
 */
export function gcpMessageParts(text: string): {
	readonly headline: string
	readonly body: ReadonlyArray<string>
	readonly answer: string | null
} {
	const [, message = text, answer] = /^(.*?)\s*(\([^()]*\))?$/s.exec(Str.trim(text)) ?? []
	// A sentence ends at a full stop before a space. An address ends before one too, without a stop.
	const [headline, ...body] = Str.split(/(?<=\.)\s+|(?<=https:\/\/\S+)\s+(?=[A-Z])/)(message)
	return {
		headline: Str.replace(/\.$/, "")(headline),
		body,
		answer: answer === undefined ? null : Str.slice(1, -1)(answer),
	}
}

export const GCP_SCOPE_NAMES = {
	project: "Project",
	folder: "Folder",
	organization: "Organization",
} as const

/** "Organization 123456789012", "Project acme-prod". */
export const gcpScopeLabel = (connector: Pick<V2GcpConnector, "scope_type" | "scope_id">): string =>
	`${GCP_SCOPE_NAMES[connector.scope_type]} ${connector.scope_id}`

/**
 * The roles the person running the script needs on a folder or organization, next to Owner on
 * the host project. A project needs Owner alone. Mirrors the script's own permission check.
 */
export const gcpScopeRoles = (scopeType: GcpScopeType, flags: GcpFlags): ReadonlyArray<string> =>
	scopeType === "project"
		? []
		: Arr.filter(
				[
					flags.logs_enabled ? "Logs Configuration Writer" : null,
					flags.metrics_enabled || flags.security_enabled
						? scopeType === "folder"
							? "Folder IAM Admin"
							: "Organization Administrator"
						: null,
					flags.security_enabled ? "Security Center Notification Configurations Editor" : null,
				],
				(role) => role !== null,
			)

/** Why adding this scope next to the existing connections may collect a project twice, or null. */
export function gcpOverlapNote(
	scopeType: GcpScopeType,
	existing: ReadonlyArray<Pick<V2GcpConnector, "scope_type" | "scope_id">>,
): string | null {
	if (scopeType === "project") {
		return Arr.some(existing, (connector) => connector.scope_type !== "project")
			? "If this project sits inside an organization or folder you already connected, it is collected twice."
			: null
	}
	const projects = Arr.filter(existing, (connector) => connector.scope_type === "project")
	return projects.length === 0
		? null
		: `Projects you already connected (${Arr.join(
				Arr.map(projects, (project) => project.scope_id),
				", ",
			)}) are collected twice if they sit inside this ${scopeType}. Disconnect them once this connection receives data.`
}

export interface GcpConnectorDraft {
	readonly scopeType: GcpScopeType
	/** A project ID, or the numeric ID of a folder or organization. */
	readonly scopeId: string
	/** Read only for a folder or organization; a project is its own host project. */
	readonly hostProjectId: string
	readonly logsEnabled: boolean
	readonly metricsEnabled: boolean
	readonly securityEnabled: boolean
}

const decodeCreateRequest = Schema.decodeUnknownOption(V2GcpCreateConnectorRequest)

/**
 * The create request for a draft, decoded with the API's own schema; none while a field is wrong.
 * The schema allows every opt-in off and the API then refuses, so that case is none here too.
 */
export const gcpCreateRequest = (draft: GcpConnectorDraft): Option.Option<V2GcpCreateConnectorRequest> => {
	if (!draft.logsEnabled && !draft.metricsEnabled && !draft.securityEnabled) return Option.none()
	const optIns = {
		logs_enabled: draft.logsEnabled,
		metrics_enabled: draft.metricsEnabled,
		security_enabled: draft.securityEnabled,
	}
	return decodeCreateRequest(
		draft.scopeType === "project"
			? { scope_type: "project", scope_id: Str.trim(draft.scopeId), ...optIns }
			: {
					scope_type: draft.scopeType,
					scope_id: Str.trim(draft.scopeId),
					project_id: Str.trim(draft.hostProjectId),
					...optIns,
				},
	)
}

export const isGcpProjectId = Schema.is(GcpProjectId)

export const isGcpResourceNumber = Schema.is(GcpResourceNumber)

/** The runtimes whose application output a sink can forward, in display order, with what each covers. */
export const GCP_LOG_RUNTIMES = [
	{ value: "cloud_run", label: "Cloud Run", hint: "Services, jobs and 2nd gen functions" },
	{ value: "cloud_functions", label: "Cloud Functions", hint: "1st gen" },
	{ value: "app_engine", label: "App Engine", hint: "Standard and flexible" },
	{ value: "gke", label: "GKE containers", hint: "Usually collected in the cluster" },
] as const satisfies ReadonlyArray<{ value: GcpLogRuntime; label: string; hint: string }>

/** What the configuration's log filter holds; null is a choice not made. */
export interface GcpLogFilterDraft {
	/** Leave an existing sink's filter as it is. */
	readonly keep: boolean | null
	/**
	 * The runtimes whose application output a new filter forwards. Null until the admin says their
	 * workloads can't send it over OpenTelemetry: until then none is forwarded or can be ticked.
	 */
	readonly runtimes: ReadonlyArray<GcpLogRuntime> | null
}

/**
 * What the configuration's log filter stands on. Nothing chosen: an existing sink keeps its filter,
 * so running the script again for another change never resets it, and a new sink forwards no
 * application output. `applicationLogs` is what the script is asked for: undefined keeps the filter.
 */
export const gcpLogFilterChoice = (draft: GcpLogFilterDraft, sinkExists: boolean) => {
	const keep = sinkExists && (draft.keep ?? true)
	const runtimes = draft.runtimes ?? []
	return {
		keep,
		runtimes,
		/** The runtime ticks are open: the admin can't send application output over OpenTelemetry. */
		forwardsOutput: draft.runtimes !== null,
		applicationLogs: keep ? undefined : runtimes,
	}
}

const LOG_ROUTER_SCOPE = { project: "project", folder: "folder", organization: "organizationId" } as const

/** The console's Log Router for the scope that holds the connection's sink. */
export const logRouterUrl = (connector: Pick<V2GcpConnector, "scope_type" | "scope_id">): string =>
	`https://console.cloud.google.com/logs/router?${LOG_ROUTER_SCOPE[connector.scope_type]}=${encodeURIComponent(connector.scope_id)}`

/**
 * Opens the Google Cloud console on the host project with a Cloud Shell terminal attached. Cloud
 * Shell starts with the console's active project, and the scripts name the project on every
 * command, so a console that ignores the hint still runs them against the right one.
 */
export const cloudShellUrl = (projectId: string): string =>
	`https://console.cloud.google.com/?cloudshell=true&project=${encodeURIComponent(projectId)}`
