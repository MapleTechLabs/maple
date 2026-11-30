import { toEpochMs } from "@maple/ui/lib/time-format"
import { Clock, Duration, Option, Schema, Stream, Array as Arr } from "effect"
import { AsyncData, Subscription } from "foldkit"
import { type OrgCollections, orgLive } from "../../../data/collections/org-collections"
import { liveQueryStream } from "../../../data/live-query"
import { presentTicks } from "../../../data/poll"
import type { Resources } from "../../../platform/resources"
import type { PageSubscriptionInput } from "../../contract"
import { Message } from "./message"
import type { Model } from "./model"

/** The names the escalation confirmation would list. */
const destinations = (orgId: string): Stream.Stream<Message, never, OrgCollections> =>
	orgLive(orgId, (set) =>
		liveQueryStream(
			(q) => q.from({ d: set.alertDestinations }),
			(rows) =>
				Message.UpdatedDestinations({
					orgId,
					destinations: Arr.map(rows, (row) => ({ id: row.id, name: row.name })),
				}),
		),
	)

/** The lease countdown's clock: at once, every second while the tab is shown, ending at expiry. */
const leaseClock = (expiresAtMs: number) =>
	presentTicks(Duration.seconds(1)).pipe(
		Stream.mapEffect(() => Clock.currentTimeMillis),
		Stream.takeUntil((nowMs) => nowMs >= expiresAtMs),
		Stream.map((nowMs) => Message.TickedLeaseClock({ nowMs })),
	)

/** When the held lease expires, or null once there is none or the clock has passed it. */
const liveLeaseExpiry = (model: Model): number | null =>
	Option.match(AsyncData.getData(model.detail.data), {
		onNone: () => null,
		onSome: (detail) => {
			if (detail.lease_holder === null || detail.lease_expires_at === null) return null
			const expiresAtMs = toEpochMs(detail.lease_expires_at)
			const nowMs = model.leaseNowMs === 0 ? model.nowMs : model.leaseNowMs
			return Number.isNaN(expiresAtMs) || nowMs >= expiresAtMs ? null : expiresAtMs
		},
	})

export const subscriptions = Subscription.make<PageSubscriptionInput<Model>, Message, Resources>()(
	(entry) => ({
		destinations: entry(
			{ orgId: Schema.String },
			{
				modelToDependencies: ({ context }) => ({ orgId: context.orgId }),
				dependenciesToStream: ({ orgId }) => destinations(orgId),
			},
		),
		leaseClock: entry(
			{ expiresAtMs: Schema.NullOr(Schema.Number) },
			{
				modelToDependencies: ({ model }) => ({ expiresAtMs: liveLeaseExpiry(model) }),
				dependenciesToStream: ({ expiresAtMs }) =>
					expiresAtMs === null ? Stream.empty : leaseClock(expiresAtMs),
			},
		),
	}),
)
