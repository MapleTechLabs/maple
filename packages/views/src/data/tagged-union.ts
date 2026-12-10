import { Array as Arr, Record as Rec, Schema, SchemaAST, type Types } from "effect"

/**
 * Tagged structs and unions whose variants are callable constructors (`Message.Clicked({ id })`),
 * the API Foldkit's `defineMessageUnion` / `defineTaggedUnion` / `taggedStruct` gave. Each variant
 * is also its `Schema.TaggedStruct`, and a union is a `Schema.TaggedUnion` (`match`, `guards`, `cases`).
 */
export type CallableTaggedStruct<
	Tag extends string,
	Fields extends Schema.Struct.Fields,
> = Schema.TaggedStruct<Tag, Fields> &
	(keyof Fields extends never
		? (
				value?: Parameters<Schema.TaggedStruct<Tag, Fields>["make"]>[0] | void,
			) => Types.Simplify<Schema.Struct.Type<{ readonly _tag: Schema.tag<Tag> } & Fields>>
		: (
				value: Parameters<Schema.TaggedStruct<Tag, Fields>["make"]>[0],
			) => Types.Simplify<Schema.Struct.Type<{ readonly _tag: Schema.tag<Tag> } & Fields>>)

type CasesByTag = Record<string, Schema.Struct.Fields>

type BaseTaggedUnion<Cases extends CasesByTag> = Schema.TaggedUnion<{
	readonly [Tag in keyof Cases & string]: Schema.TaggedStruct<Tag, Cases[Tag]>
}>

type VariantNameCollision<Name extends PropertyKey> = Readonly<{
	"Variant names must not conflict with union properties": Name
}>

type ValidateVariantNames<Cases extends CasesByTag> =
	Extract<keyof Cases, keyof Schema.TaggedUnion<{}>> extends infer Name
		? [Name] extends [never]
			? unknown
			: VariantNameCollision<Name & PropertyKey>
		: never

type UnionType<Cases extends CasesByTag> = BaseTaggedUnion<Cases>["Type"]

type MatchCases<Cases extends CasesByTag, Input extends UnionType<Cases>, Output> = {
	readonly [Tag in keyof Cases & string]: (value: Extract<Input, { readonly _tag: Tag }>) => Output
}

type CaseReturns<Handlers> = {
	[Tag in keyof Handlers]-?: NonNullable<Handlers[Tag]> extends (...args: never) => infer Output
		? Output
		: never
}[keyof Handlers]

type ValidateHandlers<Cases extends CasesByTag, Handlers> = {
	readonly [Tag in Exclude<keyof Handlers, keyof Cases & string>]: never
}

/** `match(value, handlers)` or `match(handlers)`, with an optional explicit `Output` type argument. */
type TaggedUnionMatch<Cases extends CasesByTag> = {
	<Input extends UnionType<Cases>, const Handlers extends MatchCases<Cases, Input, unknown>>(
		value: Input,
		cases: Handlers & ValidateHandlers<Cases, Handlers>,
	): CaseReturns<Handlers>
	<const Handlers extends MatchCases<Cases, UnionType<Cases>, unknown>>(
		cases: Handlers & ValidateHandlers<Cases, Handlers>,
	): (value: UnionType<Cases>) => CaseReturns<Handlers>
	<Output, Input extends UnionType<Cases> = UnionType<Cases>>(
		cases: MatchCases<Cases, Input, Output>,
	): (value: Input) => Output
	<Output, Input extends UnionType<Cases> = UnionType<Cases>>(
		value: Input,
		cases: MatchCases<Cases, Input, Output>,
	): Output
}

type MatchOrElseCases<Cases extends CasesByTag, Input extends UnionType<Cases>, Output> = {
	readonly [Tag in keyof Cases & string]?: (value: Extract<Input, { readonly _tag: Tag }>) => Output
}

type HandledTags<Cases extends CasesByTag, Handlers> = Extract<
	{ [Tag in keyof Handlers]-?: {} extends Pick<Handlers, Tag> ? never : Tag }[keyof Handlers],
	keyof Cases & string
>

/** `matchOrElse(value, handlers, orElse)` or `matchOrElse(handlers, orElse)`: some variants, a fallback for the rest. */
type TaggedUnionMatchOrElse<Cases extends CasesByTag> = {
	<
		Input extends UnionType<Cases>,
		const Handlers extends MatchOrElseCases<Cases, Input, unknown>,
		Fallback,
	>(
		value: Input,
		cases: Handlers & ValidateHandlers<Cases, Handlers>,
		orElse: (value: Exclude<Input, { readonly _tag: HandledTags<Cases, Handlers> }>) => Fallback,
	): CaseReturns<Handlers> | Fallback
	<const Handlers extends MatchOrElseCases<Cases, UnionType<Cases>, unknown>, Fallback>(
		cases: Handlers & ValidateHandlers<Cases, Handlers>,
		orElse: (
			value: Exclude<UnionType<Cases>, { readonly _tag: HandledTags<Cases, Handlers> }>,
		) => Fallback,
	): (value: UnionType<Cases>) => CaseReturns<Handlers> | Fallback
	<Output, Input extends UnionType<Cases> = UnionType<Cases>>(
		cases: MatchOrElseCases<Cases, Input, Output>,
		orElse: (value: Input) => Output,
	): (value: Input) => Output
	<Output, Input extends UnionType<Cases> = UnionType<Cases>>(
		value: Input,
		cases: MatchOrElseCases<Cases, Input, Output>,
		orElse: (value: Input) => Output,
	): Output
}

interface UnionSchema<Cases extends CasesByTag> extends Schema.BottomLazy<
	BaseTaggedUnion<Cases>["ast"],
	UnionSchema<Cases>
> {
	readonly Type: BaseTaggedUnion<Cases>["Type"]
	readonly Encoded: BaseTaggedUnion<Cases>["Encoded"]
	readonly DecodingServices: BaseTaggedUnion<Cases>["DecodingServices"]
	readonly EncodingServices: BaseTaggedUnion<Cases>["EncodingServices"]
	readonly "~type.make.in": BaseTaggedUnion<Cases>["~type.make.in"]
	readonly "~type.make": BaseTaggedUnion<Cases>["~type.make"]
	readonly Iso: BaseTaggedUnion<Cases>["Iso"]
	readonly match: TaggedUnionMatch<Cases>
}

type Variants<Cases extends CasesByTag> = {
	readonly [Tag in keyof Cases & string]: CallableTaggedStruct<Tag, Cases[Tag]>
}

/** A message union: its Schema, `match`, and one callable constructor per variant. */
export type MessageUnion<Cases extends CasesByTag> = UnionSchema<Cases> & Variants<Cases>

/** A message union plus `guards`, `isAnyOf`, `cases` and `matchOrElse` (some variants, a fallback for the rest). */
export type TaggedUnion<Cases extends CasesByTag> = UnionSchema<Cases> & {
	readonly guards: BaseTaggedUnion<Cases>["guards"]
	readonly isAnyOf: BaseTaggedUnion<Cases>["isAnyOf"]
	readonly matchOrElse: TaggedUnionMatchOrElse<Cases>
	/** Each variant's struct schema, by tag. */
	readonly cases: BaseTaggedUnion<Cases>["cases"]
} & Variants<Cases>

type PlainRecord = Record<PropertyKey, unknown>

const isRecord = (value: unknown): value is PlainRecord => Object(value) === value

const assignPlainProperty = (output: PlainRecord, name: PropertyKey, value: unknown): void => {
	if (name === "__proto__") {
		Object.defineProperty(output, name, { value, writable: true, enumerable: true, configurable: true })
	} else {
		output[name] = value
	}
}

const hasInputProperty = (input: PlainRecord, name: PropertyKey): boolean =>
	name === "__proto__" ? Rec.has(input, name) : Reflect.has(input, name)

/** A field whose decoded value is the value itself (no checks, transforms or nested structures). */
const isDirectlyCopyable = (ast: SchemaAST.AST): boolean => {
	if (ast.checks !== undefined || ast.encoding !== undefined || ast.context !== undefined) return false
	switch (ast._tag) {
		case "Declaration":
		case "Arrays":
		case "Objects":
		case "Suspend":
			return false
		case "TemplateLiteral":
			return Arr.every(ast.parts, isDirectlyCopyable)
		case "Union":
			return ast.options?.mode !== "oneOf" && Arr.every(ast.types, isDirectlyCopyable)
		default:
			return true
	}
}

const directPropertyNames = (
	propertySignatures: ReadonlyArray<SchemaAST.PropertySignature>,
): ReadonlyArray<PropertyKey> | undefined =>
	Arr.every(
		propertySignatures,
		({ name, type }) => name === "_tag" || isDirectlyCopyable(SchemaAST.toType(type)),
	)
		? Arr.map(propertySignatures, ({ name }) => name)
		: undefined

type MakeInput = Parameters<Schema.TaggedStruct<string, Schema.Struct.Fields>["make"]>[0]

const makeCallable = <Tag extends string, Fields extends Schema.Struct.Fields>(
	tag: Tag,
	fields: Fields,
): CallableTaggedStruct<Tag, Fields> => {
	const schema = Schema.TaggedStruct<string, Schema.Struct.Fields>(tag, fields)
	// `make` validates the input and throws on a bad payload, so the cast only skips a compile-time check.
	// @effect-diagnostics-next-line *:off
	const make = (value: unknown) => schema.make((isRecord(value) ? value : {}) as MakeInput)
	const fieldNames = Arr.map(schema.ast.propertySignatures, ({ name }) => name)
	const copyable = Rec.has(fields, "_tag") ? undefined : directPropertyNames(schema.ast.propertySignatures)
	const isMember = Schema.is(schema)

	// Primitive-only fields: copy them, no decode.
	const copyDirect = (names: ReadonlyArray<PropertyKey>) => (value: unknown) => {
		const input = value ?? {}
		if (!isRecord(input)) return make(value)
		const output: PlainRecord = {}
		for (const name of names) {
			const inputValue = hasInputProperty(input, name) ? input[name] : undefined
			if (name === "_tag") {
				if (inputValue !== undefined && inputValue !== tag) return make(value)
				assignPlainProperty(output, name, tag)
			} else {
				assignPlainProperty(output, name, inputValue)
			}
		}
		return output
	}

	// `schema.make` deep-copies array and object fields, so live-sync rows would arrive as new
	// objects on every resend and reference caches downstream never hit. Validate with `Schema.is`
	// and keep the caller's references; anything it rejects still goes through `make`.
	const keepReferences = (value: unknown) => {
		const input = value ?? {}
		if (!isRecord(input)) return make(value)
		if (Reflect.has(input, "_tag") && input._tag !== tag) return make(value)
		const output: PlainRecord = {}
		output._tag = tag
		for (const name of fieldNames) {
			if (name !== "_tag" && hasInputProperty(input, name))
				assignPlainProperty(output, name, input[name])
		}
		return isMember(output) ? output : make(value)
	}

	const construct =
		copyable !== undefined ? copyDirect(copyable) : Rec.has(fields, "_tag") ? make : keepReferences

	// The variant is a function (the constructor) that forwards every property read to its schema.
	const forward: ProxyHandler<CallableTaggedStruct<Tag, Fields>> = {
		apply: (_target, _thisArg, argumentsList: ReadonlyArray<unknown>) => construct(argumentsList[0]),
		// oxlint-disable-next-line anti-slop/no-unknown-returns, anti-slop/no-reflect-get -- a transparent forward to the schema.
		get: (_target, property): unknown => Reflect.get(schema, property),
		has: (_target, property) => Reflect.has(schema, property),
		getPrototypeOf: () => Reflect.getPrototypeOf(schema),
	}
	// SAFETY: the target is only called through `apply`; every property comes from `schema` via `get`.
	// @effect-diagnostics-next-line *:off
	const target = function () {} as unknown as CallableTaggedStruct<Tag, Fields>
	return new Proxy(target, forward)
}

export function taggedStruct<Tag extends string>(tag: Tag): CallableTaggedStruct<Tag, {}>
export function taggedStruct<Tag extends string, Fields extends Schema.Struct.Fields>(
	tag: Tag,
	fields: Fields,
): CallableTaggedStruct<Tag, Fields>
export function taggedStruct<Tag extends string, Fields extends Schema.Struct.Fields>(
	tag: Tag,
	fields?: Fields,
): CallableTaggedStruct<Tag, Fields> | CallableTaggedStruct<Tag, {}> {
	return fields === undefined ? makeCallable(tag, {}) : makeCallable(tag, fields)
}

export function defineTaggedUnion<const Cases extends CasesByTag>(
	casesByTag: Cases & ValidateVariantNames<Cases>,
): TaggedUnion<Cases> {
	const cases: CasesByTag = casesByTag
	const callables = Rec.map(cases, (fields, tag) => makeCallable(tag, fields))
	// SAFETY: `Schema.TaggedUnion(cases)` plus one callable variant per case under its tag, which is `TaggedUnion<Cases>`.
	// @effect-diagnostics-next-line *:off
	return Object.assign(Schema.TaggedUnion(cases), callables) as unknown as TaggedUnion<Cases>
}

/** A message union: the same as `defineTaggedUnion`, named for update code. */
export function defineMessageUnion<const Cases extends CasesByTag>(
	casesByTag: Cases & ValidateVariantNames<Cases>,
): MessageUnion<Cases> {
	return defineTaggedUnion<Cases>(casesByTag)
}
