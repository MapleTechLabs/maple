// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the Dependencies page's story tests share: the fixture clock, grants and answered scenes. */
import * as Policy from "@maple/domain/policy"
import type { DependencyFindingsResponse, DependencyScanRepositoriesResponse } from "@maple/domain/http"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { expect } from "vitest"
import { findingsOf, repositoriesOf } from "../../../../lab/security-dependencies-fixture"
import type { SecurityDependenciesSearch } from "../../../../route/search"
import { securityFixtureEnvelope } from "../fixtures"
import { DependenciesPageNoDeps } from "./DependenciesPage"

export const NOW = Date.UTC(2026, 10, 1, 9, 0)
export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const ADVISORIES: SecurityDependenciesSearch = { view: "advisories" }

export const props = (search: SecurityDependenciesSearch = {}) => ({
	...securityFixtureEnvelope("org_acme"),
	search,
})

export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) =>
	expect(Effect.runPromise(Effect.scoped(steps))).resolves.toBeUndefined()

export const text = (value: string) => Locator.text(value)
/** The innermost elements whose text matches `pattern`. */
export const matching = (pattern: RegExp) =>
	Locator.make(`text ${String(pattern)}`, (root) =>
		Arr.filter(
			Locator.elements(root),
			(node) =>
				pattern.test(Locator.textOf(node)) &&
				!Arr.some(Locator.elements(node).slice(1), (child) => pattern.test(Locator.textOf(child))),
		),
	)
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

export type Answers = Readonly<{
	repositories?: DependencyScanRepositoriesResponse
	findings?: DependencyFindingsResponse
	canEdit?: boolean
	search?: SecurityDependenciesSearch
}>

/** The page with the clock, the grants and both reads answered. */
export const loaded = (answers: Answers = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(DependenciesPageNoDeps, props(answers.search))
		s.loaded("clock", NOW)
		s.loaded("grants", answers.canEdit === false ? MEMBER : ENGINEER)
		s.loaded("repositories", answers.repositories ?? repositoriesOf(NOW))
		s.loaded("findings", answers.findings ?? findingsOf(NOW))
		return s
	})

export type Scene = Effect.Success<ReturnType<typeof loaded>>

/** A loaded page, then `steps` on it. */
export const scene = (answers: Answers, steps: (s: Scene) => unknown) =>
	run(
		Effect.map(loaded(answers), (s) => {
			steps(s)
		}),
	)
