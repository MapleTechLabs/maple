// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** GitHub's card in a Story or HtmlScene on fixture reads, for its behaviour and grants tests. */
import { HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { githubProps, seededGithubCard } from "./github-fixtures"
import { GITHUB_STATUSES, type GithubCase } from "./github-states"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const CONNECTED: GithubCase = { status: "connected" }

export const argsOf = (
	s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>,
) => Arr.map(s.pending, (pending) => pending.command.args)

export const statusOf = (c: GithubCase) =>
	c.status === undefined || c.status === "failed" ? null : GITHUB_STATUSES[c.status]

/** The card as a Story (messages sent directly), its status answered as `case` has it. */
export const story = (c: GithubCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededGithubCard(c), githubProps(c))
		const status = statusOf(c)
		if (status !== null) s.loaded("status", status)
		return s
	})

/** The card drawn, clicked through its markup. */
export const given = (c: GithubCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededGithubCard(c), githubProps(c))
		const status = statusOf(c)
		if (status !== null) s.loaded("status", status)
		return s
	})
