import { assert, it } from "@effect/vitest"
import { Effect, Array as Arr } from "effect"
import { cancellationsFromBillingUpdated, decodeAutumnBillingUpdated } from "./autumn-events"

const subscription = (overrides: Record<string, unknown> = {}) => ({
	plan_id: "startup",
	status: "active",
	past_due: false,
	started_at: 1_759_248_000_000,
	canceled_at: null,
	expires_at: null,
	trial_ends_at: null,
	current_period_start: 1_761_840_000_000,
	current_period_end: 1_764_432_000_000,
	...overrides,
})

const cancellations = (planChanges: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}) =>
	decodeAutumnBillingUpdated({ customer_id: "org_42", plan_changes: planChanges, ...extra }).pipe(
		Effect.map(cancellationsFromBillingUpdated),
	)

it.effect("cancellationsFromBillingUpdated", () =>
	Effect.gen(function* () {
		{
			// reads an expired plan as ended, carrying past_due and trial
			const result = yield* cancellations([
				{
					action: "expired",
					subscription: subscription({
						status: "expired",
						past_due: true,
						// The trial ran out and the plan went with it.
						expires_at: 1_760_457_600_000,
						trial_ends_at: 1_760_457_600_000,
					}),
					previous_attributes: { status: "active" },
				},
			])
			assert.deepStrictEqual(
				Arr.map(result, ({ phase, pastDue, trial }) => ({ phase, pastDue, trial })),
				[{ phase: "ended", pastDue: true, trial: true }],
			)
		}
		{
			// does not call it a trial cancellation once the trial converted
			// `trial_ends_at` stays on the subscription long after the first paid month.
			const result = yield* cancellations([
				{
					action: "updated",
					subscription: subscription({
						trial_ends_at: 1_760_457_600_000,
						canceled_at: 1_781_000_000_000,
						expires_at: 1_783_000_000_000,
					}),
					previous_attributes: { canceled_at: null },
				},
			])
			assert.deepStrictEqual(
				Arr.map(result, ({ phase, trial }) => ({ phase, trial })),
				[{ phase: "scheduled", trial: false }],
			)
		}
		{
			// reports the ended plan of a switch, leaving the consumer to recognise it
			// The payload cannot tell a replacement plan from an add-on starting in
			// the same delivery, so nothing is dropped here.
			const result = yield* cancellations([
				{ action: "activated", subscription: subscription({ plan_id: "scale" }) },
				{ action: "expired", subscription: subscription({ status: "expired" }) },
			])
			assert.deepStrictEqual(
				Arr.map(result, ({ planId, phase }) => ({ planId, phase })),
				[{ planId: "startup", phase: "ended" }],
			)
		}
		{
			// skips the free tier, one-off purchases and entity-scoped plans
			const free = yield* cancellations([
				{ action: "expired", subscription: subscription({ plan_id: "free", status: "expired" }) },
			])
			const purchase = yield* cancellations([
				{ action: "expired", purchase: { plan_id: "credits", status: "expired" } },
			])
			const entity = yield* cancellations(
				[{ action: "expired", subscription: subscription({ status: "expired" }) }],
				{ entity_id: "seat_1" },
			)
			assert.deepStrictEqual([free, purchase, entity], [[], [], []])
		}
	}),
)
