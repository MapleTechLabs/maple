import { Array as Arr, DateTime, Effect, Option, Schema } from "effect"
import { deepEqual } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { listAll, MapleApi } from "./MapleApi"
import { MapleErrorTags, type MapleHttpErrorTag } from "./errors"
import type { Providers } from "./Providers"

const Weekday = Schema.Literals(["mon", "tue", "wed", "thu", "fri", "sat", "sun"])
const Rotation = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("daily"), handoff_time: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("weekly"), handoff_weekday: Weekday, handoff_time: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("custom"), length_hours: Schema.Number }),
])
const Restriction = Schema.Struct({
	weekdays: Schema.NonEmptyArray(Weekday),
	start_time: Schema.String,
	end_time: Schema.String,
})
const Schedule = Schema.Struct({
	name: Schema.String,
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	time_zone: Schema.String,
	layers: Schema.NonEmptyArray(
		Schema.Struct({
			name: Schema.String,
			participants: Schema.NonEmptyArray(Schema.String),
			starts_at: Schema.String,
			rotation: Rotation,
			restrictions: Schema.optionalKey(Schema.Array(Restriction)),
		}),
	),
})

const Target = Schema.Union([
	Schema.Struct({ type: Schema.Literal("schedule"), schedule_id: Schema.String }),
	Schema.Struct({ type: Schema.Literal("user"), user_id: Schema.String }),
	Schema.Struct({ type: Schema.Literal("destination"), destination_id: Schema.String }),
])
const Chain = Schema.Struct({
	name: Schema.String,
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	repeat_count: Schema.optionalKey(Schema.Number),
	steps: Schema.NonEmptyArray(
		Schema.Struct({
			wait_minutes: Schema.Number,
			targets: Schema.NonEmptyArray(Target),
		}),
	),
})

export type OnCallScheduleProps = typeof Schedule.Type
export type EscalationChainProps = typeof Chain.Type

type Attributes<Props, Key extends string> = Record<Key, string> & { name: string; configuration: Props }

export type OnCallSchedule = Resource<
	"Maple.OnCallSchedule",
	OnCallScheduleProps,
	Attributes<OnCallScheduleProps, "scheduleId">,
	never,
	Providers
>

/** Baseline rotation in the schedule's local time zone. Overrides remain in Maple. */
export const OnCallSchedule = Resource<OnCallSchedule>("Maple.OnCallSchedule")

export type EscalationChain = Resource<
	"Maple.EscalationChain",
	EscalationChainProps,
	Attributes<EscalationChainProps, "chainId">,
	never,
	Providers
>

/** Page each step's targets together, then wait for acknowledgement before continuing. */
export const EscalationChain = Resource<EscalationChain>("Maple.EscalationChain")

// Neither endpoint has unique names or ownership tags. Only an ID from state
// identifies a resource we can update. The schemas exclude live paging state.
const pagingProvider = <Props extends { name: string }, Key extends string>(
	path: string,
	missing: MapleHttpErrorTag,
	key: Key,
	identity: (id: string) => Record<Key, string>,
	wire: Schema.Decoder<Props & { id: string }>,
	configuration: (props: Props) => NoInfer<Props>,
) =>
	Effect.gen(function* () {
		const api = yield* MapleApi
		type Output = Attributes<Props, Key>
		const decode = Schema.decodeUnknownEffect(wire)
		const attributes = (raw: unknown) =>
			Effect.map(decode(raw), (item): Output => ({
				...identity(item.id),
				name: item.name,
				configuration: configuration(item),
			}))
		const url = (output: Output) => `${path}/${output[key]}`
		return {
			stables: [key],
			reconcile: Effect.fn(function* ({ news, output }: { news: Props; output: Output | undefined }) {
				const body = configuration(news)
				if (!output) return yield* api.post(path, body).pipe(Effect.flatMap(attributes))
				// A missing tracked ID must fail this update: dependents may already
				// have resolved it as stable. Alchemy sync handles recreation.
				const current = yield* api.get(url(output)).pipe(Effect.flatMap(attributes))
				if (deepEqual(body, current.configuration)) return current
				return yield* api.patch(url(output), body).pipe(Effect.flatMap(attributes))
			}),
			read: Effect.fn(function* ({ output }: { output: Output | undefined }) {
				if (!output) return undefined
				return yield* api.get(url(output)).pipe(
					Effect.flatMap(attributes),
					Effect.catchTag(missing, () => Effect.undefined),
				)
			}),
			delete: Effect.fn(function* ({ output }: { output: Output }) {
				yield* api.delete(url(output)).pipe(Effect.catchTag(missing, () => Effect.void))
			}),
			list: Effect.fn(function* () {
				const items = yield* listAll(api, path)
				return yield* Effect.forEach(items, attributes)
			}),
		}
	})

// A local timestamp would depend on the machine running Alchemy. Leave it
// for v2 to reject. Convert explicit offsets to the UTC wire format.
const rotationAnchor = (value: string) =>
	/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value)
		? Option.match(DateTime.make(value), { onSome: DateTime.formatIso, onNone: () => value })
		: value

export const OnCallScheduleProvider = () =>
	Provider.effect(
		OnCallSchedule,
		pagingProvider(
			"/v2/alerts/oncall_schedules",
			MapleErrorTags.onCallScheduleNotFound,
			"scheduleId",
			(scheduleId) => ({ scheduleId }),
			Schema.Struct({ id: Schema.String, ...Schedule.fields }),
			({ name, description, time_zone, layers }: OnCallScheduleProps) => ({
				name,
				description: description ?? null,
				time_zone,
				layers: Arr.map(layers, (layer) => ({
					...layer,
					starts_at: rotationAnchor(layer.starts_at),
					restrictions: layer.restrictions ?? [],
				})),
			}),
		),
	)

export const EscalationChainProvider = () =>
	Provider.effect(
		EscalationChain,
		pagingProvider(
			"/v2/alerts/escalation_chains",
			MapleErrorTags.escalationChainNotFound,
			"chainId",
			(chainId) => ({ chainId }),
			Schema.Struct({ id: Schema.String, ...Chain.fields }),
			({ name, description, steps, repeat_count }: EscalationChainProps) => ({
				name,
				description: description ?? null,
				steps,
				repeat_count: repeat_count ?? 0,
			}),
		),
	)
