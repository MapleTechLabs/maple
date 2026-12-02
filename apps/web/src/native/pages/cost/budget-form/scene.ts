// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The budget editor in an HtmlScene on fixture reads, for its scene and grants tests. */
import type { CostBudget } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { budgetFormOptions } from "../../../../lab/cost-budgets-fixture"
import type { CostBudgetNewSearch } from "../../../../route/search"
import type { BudgetFormOptions } from "../../../queries/cost"
import { ENGINEER } from "../budgets/states"
import { type BudgetFormModel, ENTRY_MODEL } from "./def"
import { budgetFormFixtureProps } from "./fixtures"
import { BudgetFormPageNoDeps } from "./BudgetFormPage"
import { DESTINATIONS, ORG } from "./states"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string, exact = false) => Locator.text(value, { exact })
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
export const textbox = (name: string) => HtmlLocator.role("textbox", { name })
export const switchFor = (name: string) => HtmlLocator.role("switch", { name })
export const create = button("Create budget")

export type Given = Readonly<{
	search?: CostBudgetNewSearch
	/** `null`: the session could not be read; `"pending"`: it has not answered. */
	grants?: ReadonlyArray<Policy.Permission> | null | "pending"
	isSelfHosted?: boolean
	/** `null` keeps the read pending. */
	existing?: CostBudget | LoadFailure | null
	options?: BudgetFormOptions | LoadFailure | null
	destinations?: ReadonlyArray<AlertDestinationRow> | null
	model?: Partial<BudgetFormModel>
}>

const isFailure = <A extends object>(value: A | LoadFailure): value is LoadFailure => "recovery" in value

/** The editor on a session holding `grants` (an engineer's by default), its reads answered as `options` says. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const props = budgetFormFixtureProps(ORG, {
			search: options.search,
			isSelfHosted: options.isSelfHosted,
		})
		const s = yield* HtmlScene.make(BudgetFormPageNoDeps, props)
		const grants = options.grants === undefined ? ENGINEER : options.grants
		s.given(
			{ ...ENTRY_MODEL, ...options.model },
			options.isSelfHosted === true || grants === "pending" ? {} : { grants },
		)
		if (options.isSelfHosted !== true && grants === "pending") s.keepPending("grants")
		const answered = options.options === undefined ? budgetFormOptions : options.options
		if (answered === null) s.keepPending("options")
		else if (isFailure(answered)) s.loadFailed("options", answered)
		else s.loaded("options", answered)
		const destinations = options.destinations === undefined ? DESTINATIONS : options.destinations
		if (destinations === null) s.keepPending("destinations")
		else s.loaded("destinations", destinations)
		const { existing } = options
		if (options.search?.budgetId !== undefined && existing !== undefined) {
			if (existing === null) s.keepPending("existing")
			else if (isFailure(existing)) s.loadFailed("existing", existing)
			else s.loaded("existing", existing)
		}
		return s
	})
