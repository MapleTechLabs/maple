import type { ProductEvent } from "./product-events"
import { Effect, Schema, Option } from "effect"
import type { SessionIdentity } from "../platform/session-identity"

export type { ProductEvent }

// The SDK's client entry, `import()`ed on first use so it stays out of startup. It shares the
// capture engine (on `globalThis`) with the session `platform/telemetry.ts` starts.
export class AnalyticsSdkLoadError extends Schema.TaggedError<AnalyticsSdkLoadError>()(
	"@maple/web/AnalyticsSdkLoadError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

const sdk = Effect.tryPromise({
	try: () => import("@maple-dev/effect-sdk/client"),
	catch: (cause) => new AnalyticsSdkLoadError({ message: "Could not load the analytics SDK", cause }),
})

/**
 * `trackProduct` (apps/web/src/data/product-events.ts): a `custom` session event on the session the
 * app's telemetry started. Never fails: the engine queues events until that session's sink runs.
 */
export const trackProduct = (event: ProductEvent, props?: Readonly<Record<string, unknown>>) =>
	Effect.flatMap(sdk, ({ track }) =>
		Effect.sync(() =>
			track(
				event,
				Option.getOrUndefined(Option.map(Option.fromUndefinedOr(props), (props) => ({ ...props }))),
			),
		),
	).pipe(Effect.ignore)

/** `identify()`: later session rows and events carry the user and org. */
export const identifySession = (identity: SessionIdentity | null) =>
	Effect.flatMap(sdk, ({ identify }) => Effect.sync(() => identify(identity ?? undefined))).pipe(
		Effect.ignore,
	)
