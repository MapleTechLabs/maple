import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Option, Tracer } from "effect"

import { makeSpanBuffer, type OtlpSpan } from "../shared/flushable-tracer.js"
import { nowNanos } from "../shared/time.js"
import { makeArgsScrubber, REDACTED } from "./args.js"
import { makeFoldkitTracing } from "./tracer.js"

const setup = (
	options: {
		readonly keepCommands?: ReadonlyArray<string>
		readonly startGraceMs?: number
		readonly navigationSampleRate?: number
		readonly sampleRates?: Readonly<Record<string, number>>
	} = {},
) => {
	const buffer = makeSpanBuffer()
	const tracing = makeFoldkitTracing({
		keepCommands: new Set(options.keepCommands ?? []),
		sampleRates: options.sampleRates ?? {},
		navigationSampleRate: options.navigationSampleRate ?? 1,
		navigationQuietMs: 0,
		navigationStartGraceMs: options.startGraceMs ?? 1_000,
		navigationMaxMs: 30_000,
	})
	const layer = Layer.effect(Tracer.Tracer, Effect.map(Effect.tracer, tracing.wrap)).pipe(
		Layer.provideMerge(buffer.tracerLayer),
	)
	// What Foldkit's runtime does with every Command.
	const runCommand = <A, E>(name: string, args: Record<string, unknown>, effect: Effect.Effect<A, E>) => {
		tracing.registerCommand(name)
		return Effect.runPromiseExit(
			effect.pipe(Effect.withSpan(name, { attributes: args }), Effect.provide(layer)),
		)
	}
	return { buffer, tracing, runCommand }
}

const byName = (spans: ReadonlyArray<OtlpSpan>, name: string) =>
	Option.getOrUndefined(Arr.findFirst(spans, (span) => span.name === name))

describe("Foldkit phase spans", () => {
	it("records a phase reported before the tracer existed once it does", async () => {
		const { buffer, tracing, runCommand } = setup()
		const end = nowNanos()
		tracing.recordPhase("foldkit.view", end - 2_000_000n, end, { "maple.foldkit.phase": "View" })
		// The first Command builds the layer, which is when Foldkit hands over the tracer.
		await runCommand("FocusSearch", {}, Effect.void)
		const view = byName(buffer.drain(), "foldkit.view")
		expect(view?.endTimeUnixNano).toBe(end.toString())
	})
})

describe("Command args", () => {
	it("keeps ids and flags and redacts every other value by default", () => {
		const scrub = makeArgsScrubber()
		expect(
			scrub({
				channelId: "ch_1",
				attachmentIds: ["a_1"],
				restoreContent: true,
				replyToMessageId: null,
				content: "hello there",
				token: "secret",
				draft: { text: "nested" },
			}),
		).toEqual({
			channelId: "ch_1",
			attachmentIds: ["a_1"],
			restoreContent: true,
			replyToMessageId: null,
			content: REDACTED,
			token: REDACTED,
		})
	})

	it("exports allowed keys as-is", () => {
		expect(makeArgsScrubber({ allow: ["provider"] })({ provider: "linear", token: "secret" })).toEqual({
			provider: "linear",
			token: REDACTED,
		})
	})
})
