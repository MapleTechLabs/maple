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
const stepEffect = <T, E>(options: Cloudflare.WorkflowTaskOptions<T, any, any, E>): Effect.Effect<T, E> =>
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
	it.effect("runs the Effect inside the step service and hands its value back", () =>
		Effect.gen(function* () {
			const recorded: Array<RecordedStep> = []
			const value = yield* durableStep("claim", Effect.succeed(42)).pipe(
				Effect.provideService(Cloudflare.WorkflowStep, recordingStep(recorded)),
			)
			assert.strictEqual(value, 42)
			assert.deepStrictEqual(recorded, [{ name: "claim", retries: undefined, timeout: "10 minutes" }])
		}),
	)

	// A step that only asks for retries must still carry a timeout: an explicit
	// `undefined` reaches Cloudflare's engine, beats its default in the spread,
	// and throws on the duration parse before the step can run.
	it.effect("gives a retries-only step Cloudflare's default timeout", () =>
		Effect.gen(function* () {
			const recorded: Array<RecordedStep> = []
			const retries = { limit: 3, delay: "2 seconds", backoff: "exponential" as const }
			yield* durableStep("claim", Effect.void, { retries }).pipe(
				Effect.provideService(Cloudflare.WorkflowStep, recordingStep(recorded)),
			)
			assert.deepStrictEqual(recorded, [{ name: "claim", retries, timeout: "10 minutes" }])
		}),
	)

	it.effect("forwards the retry and timeout config to the step service", () =>
		Effect.gen(function* () {
			const recorded: Array<RecordedStep> = []
			const config = {
				retries: { limit: 5, delay: "2 seconds", backoff: "exponential" as const },
				timeout: "5 minutes",
			}
			yield* durableStep("finalize", Effect.void, config).pipe(
				Effect.provideService(Cloudflare.WorkflowStep, recordingStep(recorded)),
			)
			assert.deepStrictEqual(recorded, [{ name: "finalize", ...config }])
		}),
	)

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
