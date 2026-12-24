/**
 * What a proposed action *is*, and where it is carried out.
 *
 * The API returns prose, not structured actions, so both are inferred from the
 * verb. The two are deliberately separate answers: an action can have a
 * recognisable kind and still have nowhere in Maple to perform it — "roll back
 * deploy 8f21c" is unmistakably a rollback, and there is no deploys page to send
 * anyone to. Classifying and routing together would have meant that row losing
 * its icon as well as its link.
 *
 * Routing stays conservative — the wrong link is worse than none, so an
 * unrecognised verb gets `target: null` and the node renders no call to action
 * rather than a dead one.
 */
import { signalWindowOf } from "./signal-window"
import type { V2Investigation } from "@maple/domain/http/v2"
import { Array as Arr, Option, String as Str, Schema } from "effect"

/**
 * The shape of work an action asks for. `task` is the honest fallback: it says
 * "something to do" without claiming to know what, and it keeps the icon lane
 * occupied on every row so the column still reads as a column.
 */
export type ActionKind =
	| "rollback"
	| "alert"
	| "dashboard"
	| "traces"
	| "logs"
	| "issue"
	| "config"
	| "code"
	| "service"
	| "task"

/** Each kind's name, in the order the glyph lane lists them (`ACTION_GLYPH`'s labels). */
export const ACTION_KIND_LABEL = {
	rollback: "Deploy or rollback",
	alert: "Alerting",
	dashboard: "Dashboard",
	traces: "Traces",
	logs: "Logs",
	issue: "Error issue",
	config: "Configuration",
	code: "Code change",
	service: "Service setup",
	task: "Action",
} as const satisfies Record<ActionKind, string>

export const ACTION_KINDS: ReadonlyArray<ActionKind> = [
	"rollback",
	"alert",
	"dashboard",
	"traces",
	"logs",
	"issue",
	"config",
	"code",
	"service",
	"task",
]

export interface ActionTarget {
	/** Link text, e.g. `Create alert`. */
	readonly label: string
	/** An app-relative path — always internal, never a bare external URL. */
	readonly href: string
}

export interface ActionClassification {
	readonly kind: ActionKind
	readonly target: ActionTarget | null
}

/**
 * The facts routing needs, lifted out of `V2Investigation`.
 *
 * The canvas has a whole investigation to hand; the chat report card has only an
 * `AiTriageResult` and no investigation at all. Naming what routing actually
 * consumes lets both surfaces classify the same prose the same way, instead of
 * the chat card being stuck with unclassified rows because it cannot produce an
 * investigation it never had.
 */
export interface ActionRoutingContext {
	readonly serviceName?: string | null
	/** The window looked at: a link into traces, logs or the service opens on it. */
	readonly window?: Readonly<{ startTime: string; endTime: string }> | null
	readonly scope?: string | null
	readonly issueId?: string | null
}

export const routingContextFromInvestigation = (investigation: V2Investigation): ActionRoutingContext => ({
	serviceName: investigation.snapshot.serviceName ?? null,
	window: signalWindowOf(investigation),
	scope: investigation.snapshot.scope ?? null,
	issueId: investigation.subject.type === "incident" ? (investigation.subject.issue_id ?? null) : null,
})

/**
 * Word stems, matched with a trailing inflection so "span" also catches "spans"
 * and "deploy" catches "deployed" — the report writes prose, and half its verbs
 * arrive plural or past-tense. The leading `\b` is what keeps this from matching
 * inside a longer word: "catalogue" is not a logs action.
 */
const inflected = (stems: ReadonlyArray<string>): RegExp =>
	new RegExp(`\\b(?:${Arr.join(stems, "|")})(?:s|es|d|ed|ing)?\\b`)

/**
 * Ordered most-specific first, and the order is load-bearing: "roll back the
 * deploy and alert on pool saturation" is a rollback that mentions an alert, not
 * an alert. Every pattern is matched against the lowercased sentence.
 */
const KINDS: ReadonlyArray<{ kind: ActionKind; match: RegExp }> = [
	{
		kind: "rollback",
		match: inflected(["roll ?back", "revert", "redeploy", "deploy", "ship", "release", "hotfix"]),
	},
	{ kind: "alert", match: inflected(["alert", "monitor", "threshold", "page", "notify"]) },
	{ kind: "dashboard", match: inflected(["dashboard", "chart", "graph", "panel"]) },
	// Above traces on purpose: "check telemetry ingestion … whether root spans are
	// emitted" is an instrumentation job that happens to say "spans". The bare word
	// "service" is too common to sit this high, so it keeps its own entry below.
	{ kind: "service", match: inflected(["instrument", "telemetry", "exporter", "ingest", "sdk"]) },
	{ kind: "traces", match: inflected(["trace", "span", "latency", "p9\\d", "percentile"]) },
	{ kind: "logs", match: inflected(["log", "stack ?trace"]) },
	{ kind: "issue", match: inflected(["issue", "exception", "error", "fingerprint"]) },
	{
		kind: "config",
		match: inflected([
			"pool",
			"timeout",
			"limit",
			"quota",
			"capacity",
			"scale",
			"raise",
			"lower",
			"increase",
			"config",
			"setting",
			"flag",
			"budget",
		]),
	},
	{
		kind: "code",
		match: inflected(["code", "patch", "fix", "client", "library", "handler", "retry", "circuit"]),
	},
	{ kind: "service", match: inflected(["service", "endpoint", "runtime"]) },
]

export function classifyAction(action: string, context: ActionRoutingContext): ActionClassification {
	const text = Str.toLowerCase(action)
	const kind = Option.match(
		Arr.findFirst(KINDS, (entry) => entry.match.test(text)),
		{ onNone: (): ActionKind => "task", onSome: (entry) => entry.kind },
	)
	return { kind, target: actionTarget(text, context) }
}

const encodeServices = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))

/** `path` over the investigation's window, and its service where the page filters by one. */
const within = (path: string, { window }: ActionRoutingContext, services: ReadonlyArray<string>): string => {
	const query = new URLSearchParams({
		...(services.length === 0 ? undefined : { services: encodeServices(services) }),
		...(window ? { startTime: window.startTime, endTime: window.endTime } : undefined),
	}).toString()
	return query === "" ? path : `${path}?${query}`
}

/**
 * Routing is matched independently of the kind, and in its own order — a
 * rollback that says "alert on pool_active" still has an alerts page to go to,
 * which is more use than no link at all.
 */
function actionTarget(text: string, context: ActionRoutingContext): ActionTarget | null {
	if (Str.includes("alert")(text)) return { label: "Create alert", href: "/alerts" }
	if (Str.includes("dashboard")(text)) return { label: "Open dashboards", href: "/dashboards" }
	const services = context.serviceName ? [context.serviceName] : []
	if (Str.includes("trace")(text) || Str.includes("span")(text))
		return { label: "View traces", href: within("/traces", context, services) }
	if (Str.includes("log")(text)) return { label: "Search logs", href: within("/logs", context, services) }

	const scope = context.serviceName ?? context.scope
	if (
		scope &&
		!Str.includes(" ")(scope) &&
		(Str.includes("service")(text) || Str.includes(Str.toLowerCase(scope))(text))
	) {
		return { label: "View service", href: within(`/services/${encodeURIComponent(scope)}`, context, []) }
	}

	const issueId = context.issueId
	if (issueId && (Str.includes("issue")(text) || Str.includes("error")(text))) {
		return { label: "Open issue", href: `/errors/issues/${issueId}` }
	}
	return null
}
