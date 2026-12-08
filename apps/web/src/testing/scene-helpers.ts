// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Shared Effect UI scene-test helpers (`run`, role locators, text locator). */
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })

export const text = (value: string, exact = false) => Locator.text(value, { exact })
