import {
	alertSilenceGroupBy,
	alertSilenceMatches,
	type AlertRuleDocument,
	type AlertSilenceId,
	type AlertSilenceMatchers,
	type AlertSilenceTarget,
	UNGROUPED_GROUP_KEY,
} from "@maple/domain/http"
import type {
	V2AlertSilence,
	V2AlertSilenceCreateParams,
	V2AlertSilenceMatchers,
} from "@maple/domain/http/v2"
import { Effect, Option, Order, Array as Arr } from "effect"
import { formatDateInTimezone, formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { readAllPages } from "../../../../platform/read-all-pages"
import { toEpochMs } from "@maple/ui/lib/time-format"

/** Every silence of a status still to come or in force: a missed one would read as not silenced. */
const listAll = (status: "active" | "scheduled") =>
	Effect.flatMap(Effect.service(MapleApiV2Client), (client) =>
		readAllPages((cursor) =>
			client.alertSilences.list({
				query: cursor === undefined ? { status, limit: 100 } : { status, limit: 100, cursor },
			}),
		),
	)

const listEnded = Effect.flatMap(Effect.service(MapleApiV2Client), (client) =>
	client.alertSilences.list({ query: { status: "ended", limit: 100 } }),
).pipe(Effect.map((response) => response.data))

/** The hub's list: active and scheduled in full, plus the most recently ended. */
export const listSilences = Effect.all([listAll("active"), listAll("scheduled"), listEnded], {
	concurrency: "unbounded",
}).pipe(
	Effect.mapBoth({
		onSuccess: ([active, scheduled, ended]) => [...active, ...scheduled, ...ended],
		onFailure: toLoadFailure,
	}),
)

/** What a rule or incident page needs for its badge: those in force, and those that start later. */
export const listActiveSilences = Effect.all([listAll("active"), listAll("scheduled")], {
	concurrency: "unbounded",
}).pipe(
	Effect.mapBoth({
		onSuccess: ([active, scheduled]) => [...active, ...scheduled],
		onFailure: toLoadFailure,
	}),
)

export const createSilence = (payload: V2AlertSilenceCreateParams) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.alertSilences.create({ payload })
	}).pipe(Effect.mapError(toLoadFailure))

export const endSilence = (id: AlertSilenceId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.alertSilences.end({ params: { id } })
	}).pipe(Effect.mapError(toLoadFailure))

export const startsAtMs = (silence: V2AlertSilence): number => toEpochMs(silence.starts_at)

export const endsAtMs = (silence: V2AlertSilence): number => toEpochMs(silence.ends_at)

/** Cancelled before it started: the API collapses its window to one instant. */
export const isCancelledSilence = (silence: V2AlertSilence): boolean =>
	startsAtMs(silence) === endsAtMs(silence)

/**
 * "03:00 PM" today, "Nov 7, 09:00 AM" on another day, in the viewer's zone. `h23` reads "15:00",
 * for a label beside the form's 24h time picker.
 */
export const formatSilenceTime = (
	ms: number,
	nowMs: number,
	timeZone: string,
	hourCycle?: "h12" | "h23",
): string => {
	const time = formatTimeInTimezone(ms, {
		timeZone,
		withSeconds: false,
		...Option.match(Option.fromUndefinedOr(hourCycle), {
			onNone: () => undefined,
			onSome: (hourCycle) => ({ hourCycle }),
		}),
	})
	return formatDateInTimezone(ms, { timeZone }) === formatDateInTimezone(nowMs, { timeZone })
		? time
		: `${formatDateInTimezone(ms, { timeZone, withYear: false })}, ${time}`
}

/** "15:00 to 16:00" today, "Nov 7, 15:00 to 16:00" on another day: the day is named once when both ends share it. */
export const formatSilenceRange = (
	startMs: number,
	endMs: number,
	nowMs: number,
	timeZone: string,
): string => {
	const isOneDay = formatDateInTimezone(startMs, { timeZone }) === formatDateInTimezone(endMs, { timeZone })
	const end = isOneDay
		? formatTimeInTimezone(endMs, { timeZone, withSeconds: false })
		: formatSilenceTime(endMs, nowMs, timeZone)
	return `${formatSilenceTime(startMs, nowMs, timeZone)} to ${end}`
}

/** Where a silence stands at `nowMs`, from its window rather than the status it was read with. */
export const silenceStatusAt = (silence: V2AlertSilence, nowMs: number): V2AlertSilence["status"] =>
	nowMs < startsAtMs(silence) ? "scheduled" : nowMs < endsAtMs(silence) ? "active" : "ended"

const toDomainMatchers = (matchers: V2AlertSilenceMatchers): AlertSilenceMatchers => ({
	...Option.match(Option.fromUndefinedOr(matchers.rule_ids), {
		onNone: () => undefined,
		onSome: (rule_ids) => ({ ruleIds: rule_ids }),
	}),
	...Option.match(Option.fromUndefinedOr(matchers.tags), {
		onNone: () => undefined,
		onSome: (tags) => ({ tags }),
	}),
	...Option.match(Option.fromUndefinedOr(matchers.services), {
		onNone: () => undefined,
		onSome: (services) => ({ services }),
	}),
	...Option.match(Option.fromUndefinedOr(matchers.environments), {
		onNone: () => undefined,
		onSome: (environments) => ({ environments }),
	}),
})

const byLatestEnd = Order.flip(Order.mapInput(Order.Number, endsAtMs))

/**
 * The silence in force over a rule (and one incident group of it) at `nowMs`. The latest-ending
 * one wins: notifications resume only when every matching silence has ended.
 */
export const activeSilenceFor = (
	silences: ReadonlyArray<V2AlertSilence>,
	rule: Pick<
		AlertRuleDocument,
		"id" | "tags" | "serviceNames" | "environments" | "groupBy" | "signalType" | "queryBuilderDraft"
	>,
	groupKey: string | null,
	nowMs: number,
	/** The incident's own service and environment (Maple AI Alerts incidents): they win over the rule's scope. */
	labels: AlertSilenceTarget["labels"] = null,
): Option.Option<V2AlertSilence> =>
	Arr.head(
		Arr.sort(
			Arr.filter(
				silences,
				(silence) =>
					silenceStatusAt(silence, nowMs) === "active" &&
					alertSilenceMatches(toDomainMatchers(silence.matchers), {
						ruleId: rule.id,
						tags: rule.tags,
						serviceNames: rule.serviceNames,
						environments: rule.environments,
						groupBy: alertSilenceGroupBy(rule),
						groupKey,
						labels,
					}),
			),
			byLatestEnd,
		),
	)

/** "service checkout · tag db": what a silence covers, for a list row. Rule ids read as their names. */
export const silenceScopeParts = (
	matchers: V2AlertSilenceMatchers,
	ruleName: (id: string) => string,
): ReadonlyArray<string> => [
	...Arr.map(matchers.rule_ids ?? [], (id) => `rule ${ruleName(id)}`),
	...Arr.map(matchers.services ?? [], (service) => `service ${service}`),
	...Arr.map(matchers.environments ?? [], (environment) => `env ${environment}`),
	...Arr.map(matchers.tags ?? [], (tag) => `tag ${tag}`),
]

type GroupedRule = Pick<AlertRuleDocument, "groupBy" | "signalType" | "queryBuilderDraft">

const groupedBy = (rule: GroupedRule, dimension: string): boolean => {
	const groupBy = alertSilenceGroupBy(rule)
	return groupBy !== null && groupBy.length === 1 && groupBy[0] === dimension
}

/**
 * The matchers that silence one rule, or just one incident group of it: a service group (grouped
 * by service, or a multi-service rule keyed by service) or an environment group, as the server reads them.
 */
export const matchersForRule = (
	rule: Pick<AlertRuleDocument, "id" | "serviceNames"> & GroupedRule,
	groupKey: string | null,
): V2AlertSilenceMatchers => {
	if (groupKey === null || groupKey === UNGROUPED_GROUP_KEY) return { rule_ids: [rule.id] }
	if (groupedBy(rule, "service.name") || rule.serviceNames.includes(groupKey))
		return { rule_ids: [rule.id], services: [groupKey] }
	if (groupedBy(rule, "deployment.environment")) return { rule_ids: [rule.id], environments: [groupKey] }
	return { rule_ids: [rule.id] }
}
