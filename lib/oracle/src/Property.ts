import { Arbitrary, Effect, Schema } from "effect"

/** Make thrown assertions shrinkable. Effect's checker only shrinks typed failures and false. */
const finish = <A>(result: Arbitrary.CheckResult<A, AssertionFailure>) => {
	if (result._tag === "Passed") return
	throw new Error(Arbitrary.formatCheckFailure(result) ?? result._tag)
}
class AssertionFailure extends Schema.TaggedError<AssertionFailure>()("@maple/oracle/AssertionFailure", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}
const failure = (cause: unknown) => new AssertionFailure({ message: String(cause), cause })

export const assert = <A>(
	input: Arbitrary.Arbitrary<A>,
	property: (value: A) => void | boolean,
	options?: Arbitrary.CheckOptions,
) =>
	finish(
		Effect.runSync(
			Arbitrary.checkEffect(
				input,
				(value) =>
					Effect.try({
						try: () => property(value) !== false,
						catch: failure,
					}),
				options,
			),
		),
	)

export const assertAsync = async <A>(
	input: Arbitrary.Arbitrary<A>,
	property: (value: A) => Promise<void | boolean>,
	options?: Arbitrary.CheckOptions,
) =>
	finish(
		await Effect.runPromise(
			Arbitrary.checkEffect(
				input,
				(value) =>
					Effect.tryPromise({
						try: async () => (await property(value)) !== false,
						catch: failure,
					}),
				options,
			),
		),
	)

export const sample = <A>(input: Arbitrary.Arbitrary<A>, options: Arbitrary.SampleOptions) =>
	Effect.runSync(Arbitrary.sampleEffect(input, options))
