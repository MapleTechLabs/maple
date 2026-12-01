// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What a native page tells the shell about itself: its breadcrumb trail. */
import { Subscription } from "@effect/ui"
import { Array as Arr, Effect, Stream } from "effect"
import type { BreadcrumbEntry } from "../shell"
import { Outbox } from "./outbox"

const trailKey = (entries: ReadonlyArray<BreadcrumbEntry>): string =>
	Arr.join(
		Arr.map(entries, (entry) => `${entry.label}\t${entry.href ?? ""}\t${entry.isPageHeading === true}`),
		"\n",
	)

/**
 * Reports the trail whenever it changes: the trail is the Subscription's key, so a new trail
 * closes the old report and sends the new one. Return it from the page's `subscriptions`.
 */
export const reportBreadcrumbs = (entries: ReadonlyArray<BreadcrumbEntry>) =>
	// Deps are primitives: the trail's text is its key, and the closure holds the trail itself.
	Subscription.make("breadcrumbs", trailKey(entries), () =>
		Stream.fromEffectDrain(
			Effect.gen(function* () {
				const outbox = yield* Outbox
				yield* outbox.breadcrumbs(entries)
			}),
		),
	)
