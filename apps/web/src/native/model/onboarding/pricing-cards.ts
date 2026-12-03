import type { BrandId } from "@maple/domain/brand"
import { CatalogPlansResponse } from "@maple/domain/http"
import { Schema } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as CheckoutReturn from "../kit/checkout-return"

// `PricingCards` for a planless org: the catalog, and a plan's trial or subscribe
// button, which attaches it and follows Autumn's checkout link to Stripe.

export const PlansData = AsyncData.Schema(CatalogPlansResponse, LoadFailure)

export const Model = Schema.Struct({
	plans: PlansData.schema,
	/** The plan whose button spins; kept while the page leaves for Stripe. */
	loadingPlanId: Schema.NullOr(Schema.String),
	/** Back from Stripe (`?checkout=complete`), waiting on the Autumn sync. */
	checkoutReturn: CheckoutReturn.Model,
})

export type Model = typeof Model.Type

export const init = (): Model => ({ plans: PlansData.Loading(), loadingPlanId: null, checkoutReturn: "Idle" })

/** The founder's booking page, the Enterprise card's link. */
export const ENTERPRISE_CONTACT_URL = "https://cal.com/david-granzin/30min?overlayCalendar=true"

/** The no-card trial is Maple's: Safesight's plan is always a checkout. */
export const offerFor = <O extends string>(offer: O, brand: BrandId): O | "Subscribe" =>
	brand === "safesight" ? "Subscribe" : offer
