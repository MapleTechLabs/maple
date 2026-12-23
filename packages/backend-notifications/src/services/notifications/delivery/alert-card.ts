/**
 * What a sender knows about an alert beyond its rule and value, already in words: the chat card
 * shows it in place of the generic title, summary and fields. Stored with the delivery, so a card
 * redrawn after an acknowledgement says what the first one said.
 */
import { Schema } from "effect"

export const AlertCard = Schema.Struct({
	/** Plain text, emoji included. */
	title: Schema.String,
	/** Standard markdown. */
	summary: Schema.String,
	fields: Schema.Array(
		Schema.Struct({
			label: Schema.String,
			/** Standard markdown. */
			value: Schema.String,
			/** Takes the card's full width instead of sharing a row. */
			wide: Schema.optionalKey(Schema.Boolean),
		}),
	),
	/** Shown after the link to the alert itself. */
	links: Schema.Array(Schema.Struct({ label: Schema.String, url: Schema.String })),
	/** Public URL of a chart of what was measured. */
	imageUrl: Schema.NullOr(Schema.String),
	/** Epoch ms the alert is about, shown as the card's time. */
	atMs: Schema.Number,
})
export type AlertCard = typeof AlertCard.Type
