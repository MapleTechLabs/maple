// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Google Cloud views' health bands (Effect UI), as the Foldkit `gcp/list/view-band`. */
import {
	rowHealth,
	type GcpDatabaseScope,
	type GcpServiceScope,
	type GcpSubscriptionScope,
	type GcpWorkloadScope,
	type RowRules,
} from "../../../../page/infra-integrations/gcp/list-model"
import { TONE_FILL, type Tone } from "@maple/ui/lib/tone"
import { Array as Arr } from "effect"
import type { Html } from "@effect/ui/html"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { FLEET_BAND_BOXED, FleetBand, FleetBandLoading } from "../../../kit/InfraListParts"

interface CellSpec {
	readonly label: string
	readonly hint: string
	readonly tone: Tone
	readonly segment: string
}

export interface GcpBandSpec<S extends string> {
	readonly noun: string
	readonly caption: string
	readonly cells: Readonly<Record<S, CellSpec>>
}

export const GCP_SERVICE_BAND: GcpBandSpec<GcpServiceScope> = {
	noun: "service",
	caption: "worst signal per service",
	cells: {
		serving5xx: {
			label: "Serving 5xx",
			hint: "1% or more of at least 100 requests",
			tone: "crit",
			segment: "serving 5xx",
		},
		slow: { label: "Slow", hint: "p95 latency of 1s or more", tone: "warn", segment: "slow" },
		idle: {
			label: "Idle, still billed",
			hint: "no requests but billed instance time",
			tone: "neutral",
			segment: "idle",
		},
	},
}

export const GCP_SUBSCRIPTION_BAND: GcpBandSpec<GcpSubscriptionScope> = {
	noun: "subscription",
	caption: "worst signal per subscription",
	cells: {
		backlogGrowing: {
			label: "Backlog growing",
			hint: "unacked up across the window",
			tone: "crit",
			segment: "backlog growing",
		},
		stale: {
			label: "Stale",
			hint: "oldest unacked message 10m or older",
			tone: "warn",
			segment: "stale",
		},
		deadLettering: {
			label: "Dead-lettering",
			hint: "messages moved to a DLQ",
			tone: "crit",
			segment: "dead-lettering",
		},
	},
}

export const GCP_DATABASE_BAND: GcpBandSpec<GcpDatabaseScope> = {
	noun: "instance",
	caption: "worst signal per instance",
	cells: {
		atLimit: {
			label: "At a limit",
			hint: "connections, CPU or disk at 90% or more",
			tone: "crit",
			segment: "at a limit",
		},
		slow: { label: "Slow", hint: "query p95 of 1s or more", tone: "warn", segment: "slow" },
		wraparound: {
			label: "Wraparound risk",
			hint: "half or more of transaction IDs used",
			tone: "warn",
			segment: "wraparound risk",
		},
		fillingUp: {
			label: "Filling up",
			hint: "connections, CPU or disk at 80% or more",
			tone: "warn",
			segment: "filling up",
		},
		replicaLag: {
			label: "Replica lag",
			hint: "a replica 10s or more behind",
			tone: "warn",
			segment: "replica lag",
		},
	},
}

export const gcpWorkloadBand = (noun: string): GcpBandSpec<GcpWorkloadScope> => ({
	noun,
	caption: `each ${noun} by its busiest share of a limit and its error rate`,
	cells: {
		atLimit: {
			label: "At a limit",
			hint: "90% or more of a limit",
			tone: "crit",
			segment: "at a limit",
		},
		hot: { label: "Hot", hint: "60% or more of a limit", tone: "warn", segment: "hot" },
		erroring: {
			label: "Erroring",
			hint: "5% or more of at least 100 requests",
			tone: "crit",
			segment: "erroring",
		},
	},
})

/** The worst signal's tone, hollow for a quiet problem, blue when healthy. */
export const healthDot = <S extends string, M>(h: Html.H<M>, spec: GcpBandSpec<S>, health: S | "ok") => {
	const tone: Tone = health === "ok" ? "ok" : spec.cells[health].tone
	return tone === "neutral"
		? StatusDot(h, { tone: "custom", size: "lg", className: "border border-foreground-subtle" })
		: StatusDot(h, { tone, size: "lg" })
}

export const gcpBand = <R, S extends string, M>(
	h: Html.H<M>,
	options: Readonly<{
		rows: ReadonlyArray<R>
		rules: RowRules<R, S>
		spec: GcpBandSpec<S>
		activeScope: S | undefined
		onScopeChange: (scope: S | undefined) => M
	}>,
) => {
	const { rows, rules, spec } = options
	const healths = Arr.map(rows, (row) => rowHealth(rules, row))
	const count = (health: S | "ok") => Arr.filter(healths, (candidate) => candidate === health).length
	return FleetBand(h, {
		total: rows.length,
		noun: spec.noun,
		caption: spec.caption,
		segments: [
			{ key: "healthy", count: count("ok"), className: TONE_FILL.ok },
			...Arr.map(Arr.reverse(rules.worst), (scope) => ({
				key: spec.cells[scope].segment,
				count: count(scope),
				className: TONE_FILL[spec.cells[scope].tone],
			})),
		],
		cells: Arr.map(rules.scopes, (scope) => ({
			scope,
			label: spec.cells[scope].label,
			hint: spec.cells[scope].hint,
			tone: spec.cells[scope].tone,
			value: Arr.filter(rows, (row) => rules.inScope(row, scope)).length,
		})),
		activeScope: options.activeScope,
		onScopeChange: options.onScopeChange,
		className: FLEET_BAND_BOXED,
	})
}

export const gcpBandLoading = <M>(h: Html.H<M>) => FleetBandLoading(h, 3, FLEET_BAND_BOXED)
