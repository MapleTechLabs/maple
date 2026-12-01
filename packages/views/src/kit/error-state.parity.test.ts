// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Scene } from "@effect/ui/testing"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { type LoadFailure, toLoadFailure } from "../data/load-failure"
import { parityDifference } from "../parity/render"
import { errorState, type ErrorStateOptions } from "../ui/error-state"
import { ErrorState, NetworkAutoRetry } from "./ErrorState"

const base = toLoadFailure("boom")
const retryable: LoadFailure = {
	...base,
	recovery: "retry",
	retryable: true,
	message: "Lost it. Retry in a moment.",
}
const manual: LoadFailure = { ...base, recovery: "retry", retryable: false }
const fixable: LoadFailure = {
	...base,
	type: "invalid_request_error",
	recovery: "fix_request",
	retryable: false,
}
const access: LoadFailure = {
	...base,
	type: "permission_error",
	recovery: "request_access",
	retryable: false,
}

const cases: ReadonlyArray<ErrorStateOptions<string>> = [
	{ failure: manual },
	{ failure: manual, onRetry: "Retried", title: "Traces failed", className: "mt-2" },
	{ failure: retryable, onRetry: "Retried", note: "Your data is safe." },
	{ failure: retryable, onRetry: "Retried", hidesRetryButton: true },
	{ failure: fixable, message: "Check the query.", secondaryAction: { label: "Edit", onClick: "Edited" } },
	{ failure: access, kind: "outage" },
]

describe("error state parity", () => {
	for (const variant of ["panel", "row", "inline", "quiet"] as const) {
		it(`the ${variant} variant across failures and options`, async () => {
			for (const options of cases) {
				expect(
					await parityDifference(
						(h) => errorState(h, { ...options, variant }),
						(h) => ErrorState(h, { ...options, variant }),
					),
				).toBeNull()
			}
		})
	}

	it("a retryable failure's kinds each draw their own mark", async () => {
		for (const failure of [retryable, fixable, access]) {
			expect(
				await parityDifference(
					(h) => errorState(h, { failure, variant: "row", onRetry: "Retried" }),
					(h) => ErrorState(h, { failure, variant: "row", onRetry: "Retried" }),
				),
			).toBeNull()
		}
	})
})

const HostMessage = UiSchema.TaggedEnum({ ClickedRetry: {} })

/** A page showing one failure with a retry, so a scene can see the probes it mounts. */
const Host = Html.component({
	name: "ErrorStateHost",
	props: Schema.Struct({ retryable: Schema.Boolean }),
	model: Schema.Struct({ retries: Schema.Finite }),
	message: HostMessage,
}).make({
	init: () => ({ retries: 0 }),
	update: ($) => $.evolve({ retries: (retries) => retries + 1 }),
	view: (h) =>
		ErrorState(h, {
			failure: h.props.retryable ? retryable : manual,
			onRetry: HostMessage.ClickedRetry(),
			variant: "inline",
		}),
})

const retryKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(HostMessage.ClickedRetry())

describe("error state auto-retry", () => {
	it("a retryable failure mounts the probes, keyed by its retry message", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* Scene.make(Host, { retryable: true })
					expect(() => s.expectMount(NetworkAutoRetry({ retryKey: "another message" }))).toThrow()
					s.expectMount(NetworkAutoRetry({ retryKey }))
				}),
			),
		))

	it("a failure that does not retry on its own mounts nothing", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* Scene.make(Host, { retryable: false })
					expect(() => s.expectMount(NetworkAutoRetry({ retryKey }))).toThrow()
				}),
			),
		))
})
