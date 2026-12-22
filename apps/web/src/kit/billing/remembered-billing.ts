import { BillingCustomer } from "@maple/domain/http"
import { writeLocalStorage } from "@maple/ui/lib/local-storage"
import { trySync } from "@maple/ui/lib/try-sync"
import { Array as Arr, Effect, Schema, String as Str, Struct } from "effect"
import { getNoCardTrial, getPastDueSubscription, getQuotaStatus, hasLapsedPlan } from "./plan-gating"

// The last billing answer of an org that shows a banner or the trial chip, kept so the next visit
// draws them on its first frame; a banner that lands with the read pushes the whole page down.
// Only the shell's banners read it: every gate waits for the live answer.

/** `maple.billing.notice.<orgId>`; an org without a notice has no entry. */
export const REMEMBERED_BILLING_PREFIX = "maple.billing.notice."

export const RememberedBilling = Schema.Struct({ customer: BillingCustomer, readAtMs: Schema.Number })
export type RememberedBilling = typeof RememberedBilling.Type

const CustomerJson = Schema.fromJsonString(BillingCustomer)
const encodeCustomer = Schema.encodeSync(CustomerJson)
export const decodeRememberedCustomer = Schema.decodeUnknownOption(CustomerJson)

const hasNotice = (customer: BillingCustomer, nowMs: number): boolean =>
	hasLapsedPlan(customer) ||
	getPastDueSubscription(customer) !== null ||
	getNoCardTrial(customer, nowMs) !== null ||
	getQuotaStatus(customer) !== "ok"

/** What the banners read of a customer that has something to say, else `null`. */
export const rememberedCustomerOf = (customer: BillingCustomer, nowMs: number): BillingCustomer | null =>
	hasNotice(customer, nowMs)
		? new BillingCustomer(Struct.pick(customer, ["id", "subscriptions", "trialsUsed", "balances"]))
		: null

/** Storage that throws leaves the key; the next live answer still corrects what is drawn. */
const removeKeys = (isStale: (key: string) => boolean) =>
	Effect.sync(() => {
		trySync(() => {
			const keys = Arr.filter(
				Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)),
				(key): key is string => key !== null && isStale(key),
			)
			Arr.forEach(keys, (key) => localStorage.removeItem(key))
		})
	})

/** Keeps the org's notice for the next visit, or forgets it (`null`). */
export const saveRememberedBilling = (
	orgId: string,
	customer: BillingCustomer | null,
): Effect.Effect<void> => {
	const key = `${REMEMBERED_BILLING_PREFIX}${orgId}`
	return customer === null
		? removeKeys((stored) => stored === key)
		: Effect.sync(() => {
				writeLocalStorage(key, encodeCustomer(customer))
			})
}

/** Sign-out: billing is the signed-in user's to see, so it leaves with the session. */
export const clearRememberedBilling: Effect.Effect<void> = removeKeys(
	Str.startsWith(REMEMBERED_BILLING_PREFIX),
)
