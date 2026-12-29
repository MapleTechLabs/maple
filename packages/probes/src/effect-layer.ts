import { Effect, Layer, Stream } from "effect"
import { poll, pollFailureReason, type Pollable, type ProbeSource } from "./poll.ts"

/** Polls for as long as the layer's scope is open, then disarms the probes. */
export const probeLayer = (probes: Pollable & { readonly close: () => void }, source: ProbeSource) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const signal = yield* Effect.abortSignal
			const statuses = Stream.fromAsyncIterable(poll(probes, source, signal), pollFailureReason)
			// Reports fail between normal polls, so each kind is compared with its own last status.
			const last = new Map<boolean, string>()
			yield* statuses.pipe(
				Stream.filter((status) => {
					const isReport = status.startsWith("report-")
					if (last.get(isReport) === status) return false
					last.set(isReport, status)
					return true
				}),
				Stream.runForEach((status) =>
					status === "offline" ||
					status === "forbidden" ||
					status === "invalid" ||
					status === "unavailable" ||
					status.startsWith("report-")
						? Effect.logWarning("Maple Effect probes", status)
						: Effect.void,
				),
				Effect.catch((reason) => Effect.logWarning("Maple Effect probe polling stopped", reason)),
				Effect.forkScoped,
			)
			yield* Effect.addFinalizer(() => Effect.sync(() => probes.close()))
		}),
	)
