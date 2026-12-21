import { assert, describe, it } from "@effect/vitest"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Cause, Effect, Exit, Schema, Array as Arr, Option } from "effect"
import { durableStep } from "./durable-step"

/** What alchemy's step service records for each `do`, standing in for Cloudflare's step transaction. */
interface RecordedStep {
	readonly name: string
	readonly retries: Cloudflare.WorkflowStepConfig["retries"]
	readonly timeout: Cloudflare.WorkflowStepConfig["timeout"]
}

/** The step's Effect as `task` hands it over, with the body context already provided. */
const stepEffect = <T, E, R, RR>(options: Cloudflare.WorkflowTaskOptions<T, R, RR, E>): Effect.Effect<T, E> =>
	// SAFETY: alchemy's own step wrapper makes the same narrowing before it runs the Effect.
	options.effect as Effect.Effect<T, E>

const recordingStep = (recorded: Array<RecordedStep>): Cloudflare.WorkflowStep["Service"] => ({
	do: (options) =>
		Effect.suspend(() => {
			recorded.push({ name: options.name, retries: options.retries, timeout: options.timeout })
			return stepEffect(options)
		}),
	sleep: () => Effect.void,
	sleepUntil: () => Effect.void,
	waitForEvent: () => Effect.die("unused"),
})

class StepFailure extends Schema.TaggedError<StepFailure>()("StepFailure", { message: Schema.String }) {}

describe("durableStep", () => {
	it.effect("a typed failure rejects the step in the error channel, so Cloudflare retries it", () =>
		Effect.gen(function* () {
			const failure = new StepFailure({ message: "ClickHouse 500" })
			const exit = yield* durableStep("m1:create", Effect.fail(failure)).pipe(
				Effect.provideService(Cloudflare.WorkflowStep, recordingStep([])),
				Effect.exit,
			)
			assert.isTrue(Exit.isFailure(exit))
			if (Exit.isFailure(exit)) {
				assert.isDefined(Option.getOrUndefined(Arr.findFirst(exit.cause.reasons, Cause.isFailReason)))
				assert.strictEqual(Cause.squash(exit.cause), failure)
			}
		}),
	)

	it.effect("ends the run as an interrupt when the step's Durable Object is reset, so it replays", () =>
		Effect.gen(function* () {
			const lost = new Error(
				"Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.",
			)
			const exit = yield* durableStep("agent:a1", Effect.void).pipe(
				Effect.provideService(Cloudflare.WorkflowStep, {
					...recordingStep([]),
					do: () => Effect.die(lost),
				}),
				Effect.exit,
			)
			assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
		}),
	)

	it.effect("keeps any other step defect a defect", () =>
		Effect.gen(function* () {
			const exit = yield* durableStep("agent:a1", Effect.void).pipe(
				Effect.provideService(Cloudflare.WorkflowStep, {
					...recordingStep([]),
					do: () => Effect.die(new Error("step timed out after 30 seconds")),
				}),
				Effect.exit,
			)
			assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
		}),
	)
})
