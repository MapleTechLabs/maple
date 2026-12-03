// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Budgets page in an HtmlScene on fixture reads, for its scene and grants tests. */
import type { CostBudgetListResponse, CostBudgetStatus, CostSourceSummary } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { budgetsFixtureProps } from "./fixtures"
import { BudgetsPageNoDeps } from "./BudgetsPage"
import { type BudgetsModel, ENTRY_MODEL } from "./def"
import { BUDGETS, ENGINEER } from "./states"

export const ORG = "org_acme"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string, exact = false) => Locator.text(value, { exact })
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
export const switchFor = (name: string) => HtmlLocator.role("switch", { name })
export const table = HtmlLocator.role("table", { name: "Budgets" })
export const dialog = HtmlLocator.role("alertdialog")
export const inside = Locator.inside

/** The fixture's budget called `name`. */
export const named = (name: string): CostBudgetStatus =>
	Option.getOrThrow(Arr.findFirst(BUDGETS.budgets, (budget) => budget.name === name))

export const only = (name: string): CostBudgetListResponse => ({ budgets: [named(name)] })

export type Given = Readonly<{
	/** `null` keeps the read pending. */
	list?: CostBudgetListResponse | LoadFailure | null
	/** Whether the list's answer is held while a read is in flight. */
	isRefetching?: boolean
	sources?: ReadonlyArray<CostSourceSummary> | null
	/** `null` keeps the session pending. */
	grants?: ReadonlyArray<Policy.Permission> | null
	isSelfHosted?: boolean
	model?: Partial<BudgetsModel>
}>

const isFailure = (value: CostBudgetListResponse | LoadFailure): value is LoadFailure => "recovery" in value

/** The page on a session holding `grants` (an engineer's by default), its reads answered as `options` says. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const props = budgetsFixtureProps(ORG, { isSelfHosted: options.isSelfHosted })
		const s = yield* HtmlScene.make(BudgetsPageNoDeps, props)
		const grants = options.grants === undefined ? ENGINEER : options.grants
		s.given(
			{ ...ENTRY_MODEL, ...options.model },
			options.isSelfHosted === true || grants === null ? {} : { grants },
		)
		const list = options.list === undefined ? BUDGETS : options.list
		if (list === null) s.keepPending("list")
		else if (isFailure(list)) s.loadFailed("list", list)
		else s.loaded("list", list, { waiting: options.isRefetching ?? false })
		if (options.sources === null) s.keepPending("sources")
		else s.loaded("sources", options.sources ?? [])
		if (options.isSelfHosted !== true && grants === null) s.keepPending("grants")
		return s
	})
