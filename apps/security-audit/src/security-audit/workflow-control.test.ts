import { assert, it } from "@effect/vitest"
import { Cause, Effect, Array as Arr, String as Str } from "effect"
import { type AuditWorkflowHandle, securityAuditWorkflowControl } from "./workflow-control"

/** Rejects the way alchemy's handle does: the binding's throw, wrapped by `tryPromise`, as a defect. */
const bindingThrows = (message: string) =>
	Effect.tryPromise({
		try: () => Promise.reject(new Error(message)),
		catch: (cause) => new Cause.UnknownError(cause),
	}).pipe(Effect.orDie)

const handle = (instance: {
	readonly get?: string
	readonly terminate?: string
	readonly status?: string
	readonly terminated?: Array<string>
}): AuditWorkflowHandle => ({
	create: () => Effect.void,
	get: (id) =>
		instance.get === undefined
			? Effect.succeed({
					terminate: () =>
						instance.terminate === undefined
							? Effect.sync(() => {
									instance.terminated?.push(id)
								})
							: bindingThrows(instance.terminate),
					status: () => Effect.succeed({ status: instance.status ?? "running" }),
				})
			: bindingThrows(instance.get),
})

it.effect("securityAuditWorkflowControl.cancel", () =>
	Effect.gen(function* () {
		// terminates the run's instance
		const terminated: Array<string> = []
		yield* securityAuditWorkflowControl(handle({ terminated })).cancel("run-1")
		assert.deepStrictEqual(terminated, ["run-1"])

		// treats an instance that no longer exists or already finished as cancelled
		const gone = yield* Effect.exit(
			securityAuditWorkflowControl(handle({ get: "instance.not_found" })).cancel("run-1"),
		)
		const finished = yield* Effect.exit(
			securityAuditWorkflowControl(
				handle({ terminate: "Cannot terminate a finished instance", status: "complete" }),
			).cancel("run-1"),
		)
		assert.deepStrictEqual([gone._tag, finished._tag], ["Success", "Success"])

		// treats only the binding's instance.not_found code as gone, never any other not-found
		const cancel = (message: string) =>
			Effect.exit(securityAuditWorkflowControl(handle({ get: message })).cancel("run-1"))
		const exits = yield* Effect.forEach(
			[
				"(instance.not_found) Instance does not exist",
				"HTTP 404: Not Found",
				"workflow not found: SecurityAuditWorkflow is not bound",
			],
			cancel,
		)
		assert.deepStrictEqual(
			Arr.map(exits, (exit) => exit._tag),
			["Success", "Failure", "Failure"],
		)

		// fails typed when a running instance cannot be terminated
		const error = yield* Effect.flip(
			securityAuditWorkflowControl(handle({ terminate: "internal error", status: "running" })).cancel(
				"run-1",
			),
		)
		const lookup = yield* Effect.flip(
			securityAuditWorkflowControl(handle({ get: "workflows binding unavailable" })).cancel("run-1"),
		)
		assert.deepStrictEqual(
			[error._tag, Str.includes("internal error")(error.message), lookup._tag],
			[
				"@maple/backend/platform/WorkflowCancelError",
				true,
				"@maple/backend/platform/WorkflowCancelError",
			],
		)
	}),
)

it.effect("securityAuditWorkflowControl.hasEnded", () =>
	Effect.gen(function* () {
		// over or gone means nothing will settle the row; a binding error says neither
		const ended = yield* Effect.forEach(
			[
				{ status: "running" },
				{ status: "errored" },
				{ status: "complete" },
				{ get: "instance.not_found" },
				{ get: "HTTP 404: Not Found" },
			],
			(instance) => securityAuditWorkflowControl(handle(instance)).hasEnded("run-1"),
		)
		assert.deepStrictEqual(ended, [false, true, true, true, false])
	}),
)
