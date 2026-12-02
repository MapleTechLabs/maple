// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/quick-start` scene fixtures: the page entered on a saved state, with the root's inputs. */
import { HtmlScene } from "@effect/ui/html/testing"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Effect, type Scope } from "effect"
import {
	DEFAULT_QUICK_START_STATE,
	type QuickStartState,
	type StepId,
} from "../../../../page/onboarding/quick-start-state"
import { LoadQuickStartState, PeekOAuthReturn, QuickStartMessage } from "./messages"
import type { QuickStartProps } from "./model"
import { QuickStartPage } from "./QuickStartPage"
import { fixtureNativeContext } from "../../../context"

export const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) =>
	Effect.runPromise(Effect.scoped(steps))

/** An org with a region and a plan, past the customer read. */
export const PROPS: QuickStartProps = {
	orgId: "org_1",
	needsRegion: false,
	hasPlan: true,
	isPlanActive: true,
	offer: "Trial",
	isCheckoutReturn: false,
	orgName: "Acme",
	timeZone: "UTC",
	connectContext: fixtureNativeContext({ orgId: "org_1", timeZone: "UTC" }),
}

/** A save resumed on `step`, with `completed` done. */
export const atStep = (step: StepId, completed: Readonly<Record<string, boolean>>): QuickStartState => ({
	...DEFAULT_QUICK_START_STATE,
	activeStep: step,
	completedSteps: completed,
})

export type Steps = Effect.Success<ReturnType<typeof HtmlScene.make<typeof QuickStartPage>>>

/** The page entered with `props`, its saved progress read as `state` and no OAuth return waiting. */
export const entered = (props: QuickStartProps, state: QuickStartState, then: (s: Steps) => Steps) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(QuickStartPage, props)
		s.expectHas(LoadQuickStartState.make({ key: `maple-onboarding-v6-${props.orgId}` }))
			.resolve(LoadQuickStartState, QuickStartMessage.LoadedQuickStartState({ state }))
			.resolve(PeekOAuthReturn, QuickStartMessage.Completed())
			.expectMount(DrawDitherField())
		then(s)
	})

/** Both ingest keys read. */
export const KEYS = { _tag: "Ready", publicKey: "maple_pk_test", privateKey: "maple_sk_test" } as const
