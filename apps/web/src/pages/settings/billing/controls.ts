import { isStorageFeatureId as isStorageFeature } from "@maple/domain/storage-pricing"
import type { BillingCustomer, BillingSpendLimit } from "@maple/domain/http"
import {
	UpdateBillingControlsRequest,
	UpdateBillingSpendLimit as UpdateBillingSpendLimitClass,
} from "@maple/domain/http"

import type { SpendFeatureId as CapFeatureId } from "./spend-feature"
import type { FeatureSpend, SpendFeatureId, SpendModel } from "./spend"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

export const spendLimitFor = (
	customer: BillingCustomer | undefined,
	featureId: SpendFeatureId,
): BillingSpendLimit | undefined =>
	Option.getOrUndefined(
		Arr.findFirst(
			customer?.billingControls?.spendLimits ?? [],
			(limit) => limit.featureId === featureId && limit.enabled,
		),
	)

/**
 * Upsert one feature's overage cap; the API merges it over the other features'
 * caps. A disabled entry removes the cap. Usage alerts are omitted so the ones
 * an org already has are left untouched.
 */
export const updateFeatureControls = ({
	featureId,
	overageLimit,
}: {
	readonly featureId: CapFeatureId
	readonly overageLimit: number | null
}): UpdateBillingControlsRequest =>
	new UpdateBillingControlsRequest({
		spendLimits: [
			new UpdateBillingSpendLimitClass({
				featureId,
				enabled: overageLimit !== null,
				...(!(overageLimit === null) ? { limitType: "absolute" as const, overageLimit } : undefined),
			}),
		],
	})

/** Can a cap bound this feature's bill? Not when it is unlimited, hard-capped or has no known rate. */
export const capApplies = (feature: FeatureSpend): boolean =>
	// Storage is never capped: a cap would refuse the daily bill for data already kept.
	!isStorageFeature(feature.featureId) &&
	!feature.unlimited &&
	feature.ratePerUnit !== null &&
	feature.overageAllowed !== false

/** Features that bill overage with no cap; any one of them leaves the maximum invoice unbounded. */
export const uncappedFeatures = (
	model: SpendModel,
	customer: BillingCustomer | undefined,
): ReadonlyArray<FeatureSpend> =>
	Arr.filter(
		model.features,
		(feature) =>
			capApplies(feature) && spendLimitFor(customer, feature.featureId)?.overageLimit === undefined,
	)

/** Paid storage past what is included: billed daily and never capped, so it has no ceiling. */
const isBilledStorage = (feature: FeatureSpend): boolean =>
	isStorageFeature(feature.featureId) &&
	!feature.unlimited &&
	feature.ratePerUnit !== null &&
	feature.overageAllowed !== false

/** Does the plan bill storage past its allowance? Then no cap bounds the invoice. */
export const billsStorage = (model: SpendModel): boolean => Arr.some(model.features, isBilledStorage)

/** Maximum invoice when every paid feature has a cap; null means unbounded. */
export const maximumInvoiceCents = (
	model: SpendModel | null,
	customer: BillingCustomer | undefined,
): number | null => {
	if (model === null || model.partial) return null
	if (uncappedFeatures(model, customer).length > 0) return null
	if (billsStorage(model)) return null
	return Arr.reduce(model.features, model.baseCents, (maximum, feature) => {
		const limit = spendLimitFor(customer, feature.featureId)?.overageLimit
		if (!capApplies(feature) || limit === undefined || feature.ratePerUnit === null) return maximum
		return Num.sum(maximum, Num.round(Num.multiply(Num.multiply(limit, feature.ratePerUnit), 100), 0))
	})
}

export type CapInput = { readonly valid: true; readonly cap: number | null } | { readonly valid: false }

/** Plain decimals only: `Number()` alone would accept "1e3", "0x10" and "Infinity". */
const DECIMAL = /^(\d+(\.\d*)?|\.\d+)$/

/** A typed cap: empty removes the cap, zero or more sets it, anything else is invalid. */
export const parseCapInput = (raw: string): CapInput => {
	const trimmed = Str.trim(raw)
	if (trimmed === "") return { valid: true, cap: null }
	return DECIMAL.test(trimmed) ? { valid: true, cap: Number(trimmed) } : { valid: false }
}
