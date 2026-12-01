import { rowsToAlertDestinationDocuments } from "@maple/web-data/collections/alerts"
import { Clock, Duration, Effect, Schema, Stream } from "effect"
import { Subscription } from "foldkit"
import { pollTicks } from "../../../data/poll"
import type { PageSubscriptionInput } from "../../contract"
import { destinationRows } from "../../kit/alert-collections"
import type { Resources } from "../../../platform/resources"
import { Message, type Model } from "./model"

/** The clock is read every minute, so "first seen 3d ago" moves. */
const CLOCK = Duration.minutes(1)

export const subscriptions = Subscription.make<PageSubscriptionInput<Model>, Message, Resources>()(
	(entry) => ({
		clock: entry(
			{},
			{
				modelToDependencies: () => ({}),
				dependenciesToStream: () =>
					pollTicks(CLOCK).pipe(
						Stream.mapEffect(() =>
							Effect.map(Clock.currentTimeMillis, (nowMs) => Message.ReadClock({ nowMs })),
						),
					),
			},
		),
		// Destinations for overdue notices, read only while the due-date dialog is open.
		destinations: entry(
			{ orgId: Schema.String, isReading: Schema.Boolean },
			{
				modelToDependencies: ({ model, context }) => ({
					orgId: context.orgId,
					isReading: model.policyDialog.isOpen,
				}),
				dependenciesToStream: ({ orgId, isReading }) =>
					isReading
						? destinationRows(orgId, (rows) =>
								Message.UpdatedDestinations({
									destinations: rowsToAlertDestinationDocuments(rows),
								}),
							)
						: Stream.empty,
			},
		),
	}),
)
