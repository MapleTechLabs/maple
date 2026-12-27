import { DateTime, Equal, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import * as Effect from "effect/Effect"
import { deepEqual, isResolved, type Diff } from "alchemy/Diff"
import type { Input } from "alchemy/Input"
import { listAll, type MapleApiContract } from "./MapleApi"
import { MapleResourceIdentityError, type MapleHttpErrorTag } from "./errors"

type Fields = Record<string, unknown>
type Cleared<Props> = { readonly [Key in keyof Props & string]?: unknown }

const instant = (value: unknown) => (typeof value === "string" ? DateTime.make(value) : Option.none())

const sameInstant = (want: unknown, got: unknown) => {
	const wanted = instant(want)
	return Option.isSome(wanted) && Equal.equals(wanted, instant(got))
}

/**
 * Whether every value written in `want` is present and equal in `got`: the API adds defaults, and
 * returns times (the `*_at` fields) in UTC with milliseconds.
 */
export const covers = (want: unknown, got: unknown): boolean => {
	if (Arr.isArray(want)) {
		return (
			Arr.isArray(got) &&
			got.length === want.length &&
			Arr.every(want, (item, i) => covers(item, got[i]))
		)
	}
	if (typeof want === "object" && want !== null) {
		if (typeof got !== "object" || got === null) return false
		const seen = got as Fields
		return Arr.every(
			Rec.toEntries(want as Fields),
			([key, value]) =>
				covers(value, seen[key]) || (Str.endsWith("_at")(key) && sameInstant(value, seen[key])),
		)
	}
	return deepEqual(want, got, { stripNullish: true })
}

/** The value to send for each prop that was declared before and no longer is: PATCH keeps what it is not sent. */
export const clearDropped = <Props extends object>(
	olds: Props | undefined,
	news: Props,
	cleared: Cleared<Props>,
): Fields =>
	Rec.fromEntries(
		// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.toEntries would need a cast
		Arr.filter(Object.entries(cleared), ([name]) => {
			const key = name as keyof Props
			return olds?.[key] !== undefined && news[key] === undefined
		}),
	)

/**
 * The object a resource manages: the one its props name, else the one it deployed. A named one
 * must exist, and must stay the same after the first deploy.
 */
export const findManaged = <W extends { readonly id: string }, E extends { readonly _tag: string }, R>(
	fetch: (id: string) => Effect.Effect<W, E, R>,
	notFound: MapleHttpErrorTag,
	requested: string | undefined,
	deployed: string | undefined,
) =>
	Effect.gen(function* () {
		const id = requested ?? deployed
		if (id === undefined) return undefined
		const found = yield* fetch(id).pipe(
			Effect.catchIf(
				(error) => requested === undefined && error._tag === notFound,
				() => Effect.undefined,
			),
		)
		// Compared by the ID the API answers with, since it also accepts raw UUIDs.
		if (found !== undefined && deployed !== undefined && found.id !== deployed) {
			return yield* new MapleResourceIdentityError({
				message: "A managed resource's ID cannot be changed; declare a separate resource.",
				resourceId: deployed,
				requestedId: id,
			})
		}
		return found
	})

/** An adopted object cannot be replaced: the replacement would adopt it again and then delete it. Also hit when the new value was unknown while planning. */
export const refuseReplacingAdopted = (resourceId: string, prop: string) =>
	new MapleResourceIdentityError({
		message: `\`${prop}\` cannot be changed in place. If the props name the object's ID, declare a separate resource; otherwise deploy again to replace it.`,
		resourceId,
		requestedId: resourceId,
	})

const Wire = Schema.StructWithRest(Schema.Struct({ id: Schema.String, name: Schema.String }), [
	Schema.Record(Schema.String, Schema.Unknown),
])
export type Wire = typeof Wire.Type
const decodeWire = Schema.decodeUnknownEffect(Wire)

interface LifecycleSpec<Props, Attributes> {
	/** The v2 collection: `POST {collection}`, `GET`/`PATCH`/`DELETE {collection}/{id}`. */
	readonly collection: string
	readonly notFound: MapleHttpErrorTag
	/** The prop that adopts an existing object, and the attribute that holds its ID. */
	readonly idKey: keyof Props & keyof Attributes & string
	/** The create body, without the ID prop. On update, `olds` is what was deployed before. */
	readonly body: (props: Props, olds?: Props) => Fields
	/** What clears each optional prop once it is removed. */
	readonly cleared: Cleared<Props>
	/** Only accepted on create; changing it replaces the object. */
	readonly createOnly?: string
	/** Never returned by the API, so only sent when the props change. */
	readonly writeOnly?: string
	readonly attributes: (
		wire: Wire,
		configuration: Record<string, unknown>,
		output: Attributes | undefined,
	) => Attributes
}

/** Create, adopt, update and delete for an object that is one document in one v2 collection. */
export const lifecycle = <Props extends object, Attributes extends object>(
	api: MapleApiContract,
	spec: LifecycleSpec<Props, Attributes>,
) => {
	const path = (id: string) => `${spec.collection}/${encodeURIComponent(id)}`
	const fetch = (id: string) => api.get(path(id)).pipe(Effect.flatMap(decodeWire))
	const requestedId = (props: Props | undefined) => props?.[spec.idKey] as string | undefined
	const deployedId = (output: Attributes | undefined) => output?.[spec.idKey] as string | undefined
	const find = (props: Props | undefined, output: Attributes | undefined) =>
		findManaged(fetch, spec.notFound, requestedId(props), deployedId(output))
	const observable = (body: Fields) => Rec.filter(body, (_, key) => key !== spec.writeOnly)
	const toAttributes = (wire: Wire, props?: Props, output?: Attributes) =>
		spec.attributes(
			wire,
			props === undefined ? {} : Rec.map(observable(spec.body(props)), (_, key) => wire[key]),
			output,
		)

	return {
		stables: [spec.idKey],
		diff: Effect.fn(function* ({ news, olds }: { news: Input<Props>; olds: Props | undefined }) {
			if (!isResolved<Props>(news)) return undefined
			if (olds === undefined || deepEqual(olds, news, { stripNullish: true })) return undefined
			const key = spec.createOnly
			// An adopted object may leave it undeclared; `reconcile` then checks the real value.
			if (
				key !== undefined &&
				spec.body(olds)[key] !== undefined &&
				requestedId(news) === undefined &&
				!deepEqual(spec.body(olds)[key], spec.body(news)[key], { stripNullish: true })
			) {
				return { action: "replace" } as const
			}
			const update: Diff = { action: "update", stables: [spec.idKey] }
			return update
		}),
		reconcile: Effect.fn(function* ({
			news,
			olds,
			output,
		}: {
			news: Props
			olds: Props | undefined
			output: Attributes | undefined
		}) {
			const body = spec.body(news, olds)
			const current = yield* find(news, output)
			if (current === undefined) {
				const created = yield* api.post(spec.collection, body).pipe(Effect.flatMap(decodeWire))
				return toAttributes(created, news)
			}
			const { createOnly } = spec
			if (
				createOnly !== undefined &&
				createOnly in body &&
				!covers(body[createOnly], current[createOnly])
			) {
				return yield* refuseReplacingAdopted(current.id, createOnly)
			}
			// Changed props are sent whole: `covers` cannot see a nested key that was removed.
			if (
				olds !== undefined &&
				deepEqual(olds, news, { stripNullish: true }) &&
				covers(observable(body), current)
			) {
				return toAttributes(current, news, output)
			}
			const updated = yield* api
				.patch(path(current.id), {
					...clearDropped(olds, news, spec.cleared),
					...Rec.filter(body, (_, key) => key !== createOnly),
				})
				.pipe(Effect.flatMap(decodeWire))
			return toAttributes(updated, news, output)
		}),
		delete: Effect.fn(function* ({ output }: { output: Attributes }) {
			yield* api.delete(path(output[spec.idKey] as string)).pipe(
				Effect.catchIf(
					(error) => error._tag === spec.notFound,
					() => Effect.void,
				),
			)
		}),
		read: Effect.fn(function* ({
			olds,
			output,
		}: {
			olds: Props | undefined
			output: Attributes | undefined
		}) {
			// Without an output nothing is owned yet: a failed adoption must not make a destroy delete the object.
			if (output === undefined) return undefined
			const found = yield* find(olds, output)
			return Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(found), (found) => toAttributes(found, olds, output)),
			)
		}),
		list: Effect.fn(function* () {
			const items = yield* listAll(api, spec.collection)
			return yield* Effect.forEach(items, (item) =>
				Effect.map(decodeWire(item), (wire) => toAttributes(wire)),
			)
		}),
	}
}

/** The declared props as a request body, without the ID prop. */
export const declared = <Props extends object>(props: Props, idKey?: keyof Props): Fields =>
	Rec.fromEntries(
		// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.toEntries would need a cast
		Arr.filter(Object.entries(props), ([key, value]) => value !== undefined && key !== idKey),
	)
