/**
 * Each org's current plan from Maple's own server plan events, for the paying split. A plan is
 * active when its latest `plan_started` is after its latest `plan_cancelled`, so the double-fired
 * cancels on webhook retries do not matter.
 */
import {
	BRING_YOUR_OWN_CLOUD_ADDON_ID,
	ENTERPRISE_SCIM_ADDON_ID,
	ENTERPRISE_SSO_ADDON_ID,
	OPENROUTER_BYOK_ADDON_ID,
	TRIAL_PLAN_ID,
} from "@maple/domain/billing"
import { Array as Arr, Number as Num, Order, Record as Rec, Schema, String as Str } from "effect"
import { Count, quote } from "./sources.ts"

export interface OrgPlan {
	readonly org: string
	readonly plan: string
	readonly paying: boolean
	/** Unix ms of the latest plan event. */
	readonly updatedAt: number
}

const ADD_ONS: ReadonlyArray<string> = [
	BRING_YOUR_OWN_CLOUD_ADDON_ID,
	OPENROUTER_BYOK_ADDON_ID,
	ENTERPRISE_SSO_ADDON_ID,
	ENTERPRISE_SCIM_ADDON_ID,
]

/** The legacy free tier and the no-card trial are plans nobody pays for. */
const NOT_PAYING: ReadonlyArray<string> = ["free", TRIAL_PLAN_ID]

export const isPayingPlan = (plan: string): boolean => !Arr.contains(NOT_PAYING, Str.toLowerCase(plan))

export const plansSql = (internalOrgId: string): string => {
	const internal = quote(internalOrgId)
	const at = (event: string) =>
		`toUInt64(toUnixTimestamp64Milli(toDateTime64(maxIf(Timestamp, EventName = '${event}'), 3)))`
	return `SELECT GroupId AS org, Attributes['plan_id'] AS plan,
	${at("plan_started")} AS started, ${at("plan_cancelled")} AS cancelled
FROM product_events
WHERE OrgId = ${internal} AND Source = 'server' AND EventName IN ('plan_started', 'plan_cancelled')
	AND GroupId != '' AND GroupId != ${internal} AND Attributes['plan_id'] != ''
	AND Attributes['environment'] NOT LIKE 'pr-%'
GROUP BY org, plan`
}

export const PlanRow = Schema.Struct({
	org: Schema.String,
	plan: Schema.String,
	started: Count,
	cancelled: Count,
})
export type PlanRow = typeof PlanRow.Type
export const decodePlanRows = Schema.decodeUnknownEffect(Schema.Array(PlanRow))

const isActive = (row: PlanRow): boolean => row.started > 0 && row.started > row.cancelled
const lastEvent = (row: PlanRow): number => Num.max(row.started, row.cancelled)
const byStarted = Order.mapInput(Order.Number, (row: PlanRow) => row.started)
const byLastEvent = Order.mapInput(Order.Number, lastEvent)

const currentPlan = (group: Arr.NonEmptyReadonlyArray<PlanRow>): OrgPlan => {
	const updatedAt = Arr.reduce(group, 0, (acc, row) => Num.max(acc, lastEvent(row)))
	return Arr.match(Arr.filter(group, isActive), {
		onNonEmpty: (active) => {
			const current = Arr.max(active, byStarted)
			return {
				org: current.org,
				plan: current.plan,
				paying: Arr.some(active, (row) => isPayingPlan(row.plan)),
				updatedAt,
			}
		},
		onEmpty: () => {
			const last = Arr.max(group, byLastEvent)
			return { org: last.org, plan: `${last.plan} (cancelled)`, paying: false, updatedAt }
		},
	})
}

/** Reduce per-(org, plan) event times to each org's current plan. Add-ons are ignored. */
export const orgPlansOf = (rows: ReadonlyArray<PlanRow>): ReadonlyArray<OrgPlan> =>
	Arr.map(
		Rec.values(
			Arr.groupBy(
				Arr.filter(rows, (row) => !Arr.contains(ADD_ONS, row.plan)),
				(row) => row.org,
			),
		),
		currentPlan,
	)
