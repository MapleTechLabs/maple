/** The schedule form's edits as pure steps on the draft. */
import { UserId } from "@maple/domain/http"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import {
	emptyLayer,
	emptyRestriction,
	type Form,
	type LayerDraft,
	MAX_ONCALL_LAYERS,
	MAX_ONCALL_RESTRICTIONS,
	type RestrictionDraft,
} from "../model/shared/schedule-draft"
import type { Direction } from "./messages"

/** Swaps an item with its neighbour; at either end the list stays as it is. */
export const moved = <A>(items: ReadonlyArray<A>, index: number, direction: Direction): ReadonlyArray<A> => {
	const to = direction === "up" ? Num.decrement(index) : Num.increment(index)
	const moving = items[index]
	const other = items[to]
	if (moving === undefined || other === undefined) return items
	return Arr.map(items, (item, at) => (at === index ? other : at === to ? moving : item))
}

export const swapIndex = <A>(items: ReadonlyArray<A>, find: (item: A) => boolean, direction: Direction) =>
	Option.match(Arr.findFirstIndex(items, find), {
		onNone: () => items,
		onSome: (index) => moved(items, index, direction),
	})

export const editLayer = (form: Form, key: string, edit: (layer: LayerDraft) => LayerDraft): Form => ({
	...form,
	layers: Arr.map(form.layers, (layer) => (layer.key === key ? edit(layer) : layer)),
})

export const editRestriction = (
	form: Form,
	key: string,
	restrictionKey: string,
	edit: (restriction: RestrictionDraft) => RestrictionDraft,
): Form =>
	editLayer(form, key, (layer) => ({
		...layer,
		restrictions: Arr.map(layer.restrictions, (restriction) =>
			restriction.key === restrictionKey ? edit(restriction) : restriction,
		),
	}))

/** A new layer on top, starting today at the clock `nowMs`. */
export const addLayer = (form: Form, nowMs: number): Form =>
	form.layers.length >= MAX_ONCALL_LAYERS
		? form
		: {
				...form,
				layers: [...form.layers, emptyLayer(form.nextKey, form.layers.length, nowMs, form.timeZone)],
				nextKey: Num.increment(form.nextKey),
			}

export const addRestriction = (form: Form, key: string): Form => {
	const added = editLayer(form, key, (layer) =>
		layer.restrictions.length >= MAX_ONCALL_RESTRICTIONS
			? layer
			: { ...layer, restrictions: [...layer.restrictions, emptyRestriction(form.nextKey)] },
	)
	return { ...added, nextKey: Num.increment(added.nextKey) }
}

/** Each layer keeps its wall-clock start, now read in the new zone, so what is shown is what saves. */
export const withZone = (form: Form, zone: string): Form =>
	zone === form.timeZone
		? form
		: {
				...form,
				timeZone: zone,
				layers: Arr.map(form.layers, (layer) => ({ ...layer, startsAtMs: null })),
			}

const decodeUserId = Schema.decodeUnknownOption(UserId)

/** A pick from a layer's "Add person" menu appends the member to its rotation once. */
export const addParticipant = (form: Form, key: string, value: string): Form =>
	Option.match(decodeUserId(value), {
		onNone: () => form,
		onSome: (userId) =>
			editLayer(form, key, (layer) =>
				Arr.contains(layer.participants, userId)
					? layer
					: { ...layer, participants: [...layer.participants, userId] },
			),
	})
