/**
 * Generates the pruned, normalized OpenAPI document that the native iOS app's
 * Swift client is generated from (`apps/ios/Packages/MapleAPI`).
 *
 * The full v2 document is ~94 paths / 129 operations / 480+ schemas. Feeding
 * that to swift-openapi-generator produces six figures of Swift and a build
 * that never settles, so this script prunes it to the operations the app
 * actually calls and normalizes two Effect-isms that generate hostile Swift:
 *
 *  1. Nullability is emitted as `anyOf: [S, { type: "null" }]`, often behind an
 *     anonymous `Union_N` component. Left alone, `notes` becomes `Union_23`
 *     with a `.value1: String?` instead of `String?`. We rewrite those to `S`
 *     and drop the key from `required`: lossless, because the generator emits
 *     `decodeIfPresent`, which yields `nil` for both an explicit `null` and an
 *     absent key, and `Schema.NullOr` always emits the key.
 *  1b. Every `Schema.Number` is emitted as
 *     `anyOf: [{ type: "number" }, enum["Infinity", "-Infinity", "NaN"]]`,
 *     because Effect encodes non-finite doubles as those strings. That union
 *     is attached to *every* numeric field, so left alone each metric on
 *     `Service` becomes a struct-of-optionals. We collapse it to `number`.
 *     See `NON_FINITE_NUMBER_ENUM` for why that is the right trade.
 *  2. Error responses are per-status `anyOf` unions over literal-`_tag`
 *     branches, over half the reachable schemas. They are all structurally the
 *     same envelope, so they collapse to one `MapleErrorEnvelope` whose `_tag`
 *     is a plain string. That is how the server intends it to be consumed:
 *     `public-error.ts` documents `_tag` as "Stable semantic error tag. Branch
 *     on this exact value."
 *
 * The output is committed so the iOS CI job stays hermetic (no bun on a macOS
 * runner); drift is caught by `--check` on the cheap Linux `quality` shard.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Number as Num, Schema } from "effect"
import { OpenApi } from "effect/http-api"
import { MapleApiV2 } from "../packages/domain/src/http/v2/api"

/**
 * The operations the iOS app calls. Adding a screen means adding an id here and
 * re-running the script; the incremental cost of the allowlist is two lines.
 */
const IOS_OPERATIONS: ReadonlyArray<string> = [
	"listServices",
	"listEnvironments",
	"getService",
	"getServiceOverview",
	"queryServiceHealth",
	"queryTraceTimeseries",
	"queryTraceBreakdown",
	"listErrorIssues",
	"listErrorIssueServiceCounts",
	"getErrorIssue",
	// Error triage, as the signed-in user.
	"transitionErrorIssue",
	"claimErrorIssue",
	"releaseErrorIssue",
	"setErrorIssueSeverity",
	"searchTraces",
	"getTrace",
	"searchLogs",
	"queryLogTimeseries",
	"listDashboards",
	"getDashboard",
	"queryDashboardWidgetData",
	"listAlertIncidents",
	"getAlertIncident",
	// Answering a page, as the signed-in user.
	"acknowledgeAlertIncident",
	"unacknowledgeAlertIncident",
	"resolveAlertIncident",
	"listAlertIncidentEvents",
	// Who is on call and when the signed-in user is, in one read.
	"getOnCallOverview",
	"listAlertRules",
	"getAlertRule",
	// Charts an incident's own signal, the read the dashboard's incident page draws from.
	"previewAlertRule",
	"listAlertRuleChecks",
	"listAlertDeliveries",
	"listAnomalyIncidents",
	"getAnomalyIncident",
	"getAnomalyIncidentTimeseries",
	"listMobileDevices",
	"registerMobileDevice",
	"unregisterMobileDevice",
	"sendMobileTestPage",
	"registerLiveActivity",
	"endLiveActivity",
	"mintWidgetCredential",
	"revokeWidgetCredential",
	// Device-bound widget credentials (DPoP): register a key, then trade proofs for tokens.
	"registerDeviceCredential",
	"revokeDeviceCredential",
	"getDeviceAttestationChallenge",
	"issueDeviceToken",
	// Home Screen widgets: one read, and the only one a device credential reaches.
	"getWidgetSummary",
]

const ERROR_ENVELOPE_SCHEMA_NAME = "MapleErrorEnvelope"

/** The three strings Effect encodes non-finite doubles as. */
const NON_FINITE_NUMBER_ENUM = ["Infinity", "-Infinity", "NaN"] as const

const outputPath = fileURLToPath(
	new URL("../apps/ios/Packages/MapleAPI/Sources/MapleAPI/openapi.json", import.meta.url),
)
const checkMode = process.argv.includes("--check")

/**
 * The document is rewritten structurally, so it is modelled as plain JSON rather
 * than as Effect's `OpenAPISpec` type (which omits the generated extension
 * fields this script reads). Narrowing at every read is the point; see the
 * `as*` helpers below.
 */
type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | JsonObject
interface JsonObject {
	[key: string]: JsonValue | undefined
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const encodeJsonPretty = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const asObject = (value: JsonValue | undefined): JsonObject | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined

const asArray = (value: JsonValue | undefined): ReadonlyArray<JsonValue> | undefined =>
	Array.isArray(value) ? value : undefined

/** An array whose entries are all objects, the shape `anyOf`/`allOf`/`parameters` take. */
const asObjectArray = (value: JsonValue | undefined): ReadonlyArray<JsonObject> | undefined => {
	const entries = asArray(value)
	if (entries === undefined) return undefined
	const objects = entries.map(asObject)
	return objects.every((entry) => entry !== undefined) ? objects : undefined
}

const asString = (value: JsonValue | undefined): string | undefined =>
	typeof value === "string" ? value : undefined

const asStringArray = (value: JsonValue | undefined): ReadonlyArray<string> | undefined => {
	const entries = asArray(value)
	if (entries === undefined) return undefined
	return entries.every((entry) => typeof entry === "string") ? entries : undefined
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const

const { text: rendered, doc: renderedDoc } = render()

let existing = ""
try {
	existing = readFileSync(outputPath, "utf8")
} catch {
	existing = ""
}

if (checkMode) {
	if (existing !== rendered) {
		console.error("iOS OpenAPI spec is out of date. Run `bun run ios:openapi`.")
		process.exit(1)
	}
	const { pathCount, schemaCount } = summarize(renderedDoc)
	console.log(`iOS OpenAPI spec is up to date (${pathCount} paths, ${schemaCount} schemas).`)
} else {
	writeFileSync(outputPath, rendered)
	const { pathCount, schemaCount } = summarize(renderedDoc)
	console.log(
		`Wrote iOS OpenAPI spec (${pathCount} paths, ${schemaCount} schemas, ${byteSize(rendered)}) to ${outputPath}.`,
	)
}

function render(): { text: string; doc: JsonObject } {
	// SAFETY: `OpenApi.fromApi` returns a JSON-serializable OpenAPI document, so
	// its structuredClone is by construction a JSON object.
	const doc = structuredClone(OpenApi.fromApi(MapleApiV2)) as unknown as JsonObject

	prunePaths(doc)
	dropPropertyNames(doc)
	collapseNullableUnions(doc)
	collapseErrorResponses(doc)
	openClosedObjects(doc)
	mergeDuplicateComponents(doc)
	renameEncodedComponents(doc)
	sweepUnreachableSchemas(doc)

	const sorted = sortKeysDeep(doc)
	return { text: `${encodeJsonPretty(sorted)}\n`, doc: asObject(sorted) ?? {} }
}

/**
 * Pass 1: keep only the allowlisted operations.
 *
 * A missing id is fatal: a server-side rename must break the generator loudly
 * rather than silently shrink the client and surface days later as a confusing
 * "no such method" in Xcode.
 */
function prunePaths(doc: JsonObject): void {
	const paths = asObject(doc.paths) ?? {}
	const found = new Set<string>()

	for (const [path, rawItem] of Object.entries(paths)) {
		const item = asObject(rawItem)
		if (item === undefined) continue

		for (const method of HTTP_METHODS) {
			const operation = asObject(item[method])
			if (operation === undefined) continue

			const operationId = asString(operation.operationId)
			if (operationId !== undefined && IOS_OPERATIONS.includes(operationId)) {
				found.add(operationId)
			} else {
				delete item[method]
			}
		}

		if (HTTP_METHODS.every((method) => item[method] === undefined)) {
			delete paths[path]
		}
	}

	const missing = IOS_OPERATIONS.filter((id) => !found.has(id))
	if (missing.length > 0) {
		console.error(
			`These operations are in IOS_OPERATIONS but not in the v2 contract: ${missing.join(", ")}.\n` +
				"They were probably renamed. Update IOS_OPERATIONS in scripts/generate-ios-openapi.ts.",
		)
		process.exit(1)
	}
}

/**
 * Pass 1b: drop `propertyNames`. Effect emits it beside `additionalProperties: false` for a
 * struct that rejects extra members (`DevicePublicJwk`); it restates the declared keys as a
 * union Swift cannot use (and `openClosedObjects` drops the `additionalProperties: false` beside it).
 */
function dropPropertyNames(node: JsonValue | undefined): void {
	const array = asArray(node)
	if (array !== undefined) return array.forEach(dropPropertyNames)
	const object = asObject(node)
	if (object === undefined) return
	delete object.propertyNames
	Object.values(object).forEach(dropPropertyNames)
}

/**
 * Pass 3a: drop `additionalProperties: false`. The generator turns it into a decode that throws
 * on any unknown key, so a field the server adds later breaks every shipped build (#3018's
 * `first_acknowledged_at` broke Home on 1.0.0 (1584)). Left out, extra keys are ignored.
 */
function openClosedObjects(node: JsonValue | undefined): void {
	const array = asArray(node)
	if (array !== undefined) return array.forEach(openClosedObjects)
	const object = asObject(node)
	if (object === undefined) return
	if (object.additionalProperties === false) delete object.additionalProperties
	Object.values(object).forEach(openClosedObjects)
}

/**
 * Pass 2: rewrite `anyOf: [S, { type: "null" }]` to `S`, and mark the owning
 * property/parameter optional so the generator emits `decodeIfPresent`.
 * Also collapses Effect's non-finite-number union (see `NON_FINITE_NUMBER_ENUM`).
 */
function collapseNullableUnions(doc: JsonObject): void {
	const schemas = asObject(asObject(doc.components)?.schemas) ?? {}

	// Snapshot before any deletion: collapsing `Union_12` needs to look through
	// its `$ref` to `Union_11`, which is itself removed along the way.
	const originalSchemas: JsonObject = { ...schemas }
	const deref = (schema: JsonObject): JsonObject => {
		const ref = asString(schema.$ref)
		const name = ref === undefined ? undefined : componentNameFromRef(ref)
		if (name === undefined) return schema
		return asObject(originalSchemas[name]) ?? schema
	}
	/**
	 * Collapse one synthetic union. `nullable` says whether the *container* has
	 * to make the key optional: dropping a `null` branch moves that information
	 * onto the key, whereas dropping the non-finite-number branch does not.
	 */
	/**
	 * Peel synthetic unions until nothing changes. They nest: an optional
	 * widened enum arrives as `anyOf[anyOf[Severity, "unset"], null]`, so one
	 * pass would leave the inner union (and a struct-of-optionals) behind.
	 */
	const collapse = (schema: JsonObject): Collapsed | undefined => {
		let current = schema
		let nullable = false
		let collapsed = false

		for (let pass = 0; pass < 8; pass = Num.increment(pass)) {
			const withoutNull = nullableInnerSchema(current)
			if (withoutNull !== undefined) {
				current = withoutNull
				nullable = true
				collapsed = true
				continue
			}
			const next =
				finiteNumberSchema(current, deref) ??
				mergedStringEnum(current, deref) ??
				widenedStringUnion(current, deref) ??
				flattenedConstraintAllOf(current) ??
				singleBranchUnion(current)
			if (next === undefined) break
			current = next
			collapsed = true
		}

		return collapsed ? { schema: current, nullable } : undefined
	}

	// Named components that are nothing but a synthetic wrapper collapse into
	// whatever they wrap, and every $ref to them is redirected. Iterate to a
	// fixed point: `Union_12` wraps a number union that references `Union_11`.
	const aliases = new Map<string, Collapsed>()
	for (let pass = 0; pass < 8; pass = Num.increment(pass)) {
		let changed = false
		for (const [name, rawSchema] of Object.entries(schemas)) {
			if (aliases.has(name)) continue
			const schema = asObject(rawSchema)
			if (schema === undefined) continue
			const collapsed = collapse(schema)
			if (collapsed !== undefined) {
				aliases.set(name, collapsed)
				changed = true
			}
		}
		if (!changed) break
	}
	for (const name of aliases.keys()) delete schemas[name]

	/**
	 * Follow `$ref`s through collapsed aliases and peel unions, accumulating
	 * nullability.
	 *
	 * The two alternate rather than running once each: peeling
	 * `anyOf[$ref UserId, null]` yields a `$ref` that itself points at a
	 * collapsed alias, and stopping there would leave a dangling reference.
	 */
	const resolve = (schema: JsonObject): Collapsed => {
		let current = schema
		let nullable = false
		const seen = new Set<string>()

		for (let pass = 0; pass < 16; pass = Num.increment(pass)) {
			const ref = asString(current.$ref)
			if (ref !== undefined) {
				const name = componentNameFromRef(ref)
				const alias = name === undefined ? undefined : aliases.get(name)
				if (name === undefined || alias === undefined || seen.has(name)) break
				seen.add(name)
				current = alias.schema
				nullable = nullable || alias.nullable
				continue
			}

			const collapsed = collapse(current)
			if (collapsed === undefined) break
			current = collapsed.schema
			nullable = nullable || collapsed.nullable
		}

		return { schema: current, nullable }
	}

	const visit = (node: JsonValue | undefined): JsonValue | undefined => {
		if (Array.isArray(node)) return node.map(visit) as ReadonlyArray<JsonValue>
		const object = asObject(node)
		if (object === undefined) return node

		const properties = asObject(object.properties)
		if (properties !== undefined) {
			const required = new Set<string>(asStringArray(object.required) ?? [])
			for (const [key, value] of Object.entries(properties)) {
				const target = asObject(value)
				if (target === undefined) continue
				const { schema, nullable } = resolve(target)
				// Descend as well: a property that is itself an array or object
				// can carry a union in its `items` (`AlertRule.group_by`).
				properties[key] = visit(schema)
				if (nullable) required.delete(key)
			}
			if (required.size > 0) object.required = [...required]
			else delete object.required
		}

		for (const parameter of asObjectArray(object.parameters) ?? []) {
			const target = asObject(parameter.schema)
			if (target === undefined) continue
			const { schema, nullable } = resolve(target)
			parameter.schema = schema
			if (nullable) parameter.required = false
		}

		for (const [key, value] of Object.entries(object)) {
			if (key === "properties" || key === "parameters" || key === "required") continue
			object[key] = visit(value)
		}

		// Reached anywhere else (array items, additionalProperties), a union still
		// collapses; optionality is then carried by the element type itself.
		return resolve(object).schema
	}

	visit(doc)
}

type Collapsed = { schema: JsonObject; nullable: boolean }

/**
 * `{ anyOf: [S, { type: "null" }] }` → `S`, in any branch order. Effect flattens
 * nested unions, so a nullable union arrives as `anyOf: [A, B, null]`; that
 * becomes `anyOf: [A, B]`, which the later passes collapse further.
 */
function nullableInnerSchema(schema: JsonObject): JsonObject | undefined {
	const branches = asObjectArray(schema.anyOf)
	if (branches === undefined || branches.length < 2) return undefined

	const rest = branches.filter((branch) => branch.type !== "null")
	if (rest.length !== Num.decrement(branches.length)) return undefined

	const [inner] = rest
	if (rest.length === 1 && inner !== undefined) return mergeAnnotations(schema, inner)
	return { ...schema, anyOf: rest }
}

/**
 * `{ anyOf: [{ type: "number" }, enum["Infinity", "-Infinity", "NaN"]] }` →
 * `{ type: "number" }`.
 *
 * Effect attaches this union to every `Schema.Number`, so without it each of
 * `Service`'s eleven metrics decodes into a struct-of-optionals rather than a
 * `Double`. The trade: if the warehouse ever returns a non-finite aggregate,
 * the response fails to decode and the screen shows its error state instead of
 * silently rendering a bogus number. That is the right failure (a non-finite
 * `error_rate` is a server bug), and it is loud enough to notice.
 */
function finiteNumberSchema(
	schema: JsonObject,
	deref: (schema: JsonObject) => JsonObject,
): JsonObject | undefined {
	const branches = asObjectArray(schema.anyOf)
	if (branches === undefined || branches.length < 2) return undefined

	const isNonFiniteEnum = (branch: JsonObject): boolean => {
		const values = asStringArray(deref(branch).enum)
		return (
			values !== undefined &&
			values.length === NON_FINITE_NUMBER_ENUM.length &&
			NON_FINITE_NUMBER_ENUM.every((value) => values.includes(value))
		)
	}

	const isNumeric = (branch: JsonObject): boolean => {
		const type = deref(branch).type
		return type === "number" || type === "integer"
	}

	// Flattened unions carry the enum beside other members (`[number, nonFinite, false]`);
	// drop it wherever a numeric branch sits next to it.
	const rest = branches.filter((branch) => !isNonFiniteEnum(branch))
	if (rest.length === branches.length || !rest.some(isNumeric)) return undefined

	const [numeric] = rest
	if (rest.length === 1 && numeric !== undefined) return mergeAnnotations(schema, deref(numeric))
	return { ...schema, anyOf: rest }
}

/**
 * `{ anyOf: [enumA, enumB] }` where both branches are string enums → one enum
 * over the union of their values.
 *
 * The v2 contract widens an enum this way when a query param accepts an extra
 * sentinel: `severity` on `listErrorIssues` is `IssueSeverity | "unset"`.
 * Generated as a union it becomes a struct-of-optionals; merged it becomes the
 * single Swift enum the parameter actually is.
 */
function mergedStringEnum(
	schema: JsonObject,
	deref: (schema: JsonObject) => JsonObject,
): JsonObject | undefined {
	const branches = asObjectArray(schema.anyOf)
	if (branches === undefined || branches.length < 2) return undefined

	const values: Array<string> = []
	for (const branch of branches) {
		const resolved = deref(branch)
		const branchValues = asStringArray(resolved.enum)
		if (resolved.type !== "string" || branchValues === undefined) return undefined
		for (const value of branchValues) if (!values.includes(value)) values.push(value)
	}

	return mergeAnnotations(schema, { type: "string", enum: values })
}

/**
 * `{ anyOf: [enum, { type: "string", pattern }] }` → `{ type: "string" }`.
 *
 * A string that is one of a few names or matches a pattern (a funnel's
 * `breakdown_by`: `"country"` or `"attribute:…"`) is just a `String` to the
 * app; as a union it becomes a struct-of-optionals. The server validates.
 */
function widenedStringUnion(
	schema: JsonObject,
	deref: (schema: JsonObject) => JsonObject,
): JsonObject | undefined {
	const branches = asObjectArray(schema.anyOf)
	if (branches === undefined || branches.length < 2) return undefined

	const structural = ["$ref", "properties", "items", "allOf", "anyOf", "oneOf", "additionalProperties"]
	const resolved = branches.map(deref)
	if (resolved.some((branch) => branch.type !== "string" || structural.some((key) => key in branch))) {
		return undefined
	}
	// All-enum unions are `mergedStringEnum`'s, which keeps the values.
	if (resolved.every((branch) => asStringArray(branch.enum) !== undefined)) return undefined

	return mergeAnnotations(schema, { type: "string" })
}

/**
 * `{ type: "string", allOf: [{ minLength: 1 }, { pattern: … }] }` → one flat
 * string schema carrying those keywords directly.
 *
 * Effect emits a branded string's checks as `allOf` fragments beside the type.
 * swift-openapi-generator has no notion of intersecting constraints, so it
 * models `allOf` structurally: `_maple_TraceId` becomes a struct with
 * `value1` and `value2` rather than a `String`. Flattening loses nothing: the
 * generator does not enforce `minLength`/`pattern` either way, and the server
 * is the thing that validates.
 *
 * Only applied when every fragment is constraint- or annotation-only, so a real
 * composition (`allOf` over `$ref`s or `properties`) is left alone.
 */
function flattenedConstraintAllOf(schema: JsonObject): JsonObject | undefined {
	const fragments = asObjectArray(schema.allOf)
	if (fragments === undefined || fragments.length === 0) return undefined

	const structural = ["$ref", "properties", "items", "allOf", "anyOf", "oneOf", "additionalProperties"]
	const merged: JsonObject = {}

	for (const fragment of fragments) {
		if (structural.some((key) => fragment[key] !== undefined)) return undefined
		// A fragment may restate the parent's type, but must not contradict it.
		if (fragment.type !== undefined && fragment.type !== schema.type) return undefined
		Object.assign(merged, fragment)
	}

	const { allOf: _dropped, ...siblings } = schema
	return { ...merged, ...siblings }
}

/**
 * `{ anyOf: [S] }` → `S`. A one-member `Schema.Literals` (a platform enum with
 * one platform so far) is emitted as a single-branch union, which the
 * generator turns into a one-case enum wrapper around a one-case enum.
 */
function singleBranchUnion(schema: JsonObject): JsonObject | undefined {
	const [only, ...others] = asObjectArray(schema.anyOf) ?? []
	if (only === undefined || others.length > 0) return undefined
	return mergeAnnotations(schema, only)
}

/** Fold a wrapper's sibling annotations (title, description) onto its inner schema. */
function mergeAnnotations(wrapper: JsonObject, inner: JsonObject): JsonObject {
	const { anyOf: _dropped, ...siblings } = wrapper
	return { ...siblings, ...inner }
}

/**
 * Pass 3: every non-2xx response body becomes one `MapleErrorEnvelope`.
 *
 * The per-operation `anyOf` over literal-`_tag` branches accounts for over half
 * the reachable schemas and buys nothing: the app branches on `_tag`/`recovery`
 * as strings, exactly as the server documents.
 */
function collapseErrorResponses(doc: JsonObject): void {
	const schemas = asObject(asObject(doc.components)?.schemas) ?? {}
	schemas[ERROR_ENVELOPE_SCHEMA_NAME] = errorEnvelopeSchema()

	for (const rawItem of Object.values(asObject(doc.paths) ?? {})) {
		const item = asObject(rawItem)
		if (item === undefined) continue

		for (const method of HTTP_METHODS) {
			const responses = asObject(asObject(item[method])?.responses)
			if (responses === undefined) continue

			for (const [status, response] of Object.entries(responses)) {
				if (/^2\d\d$/.test(status)) continue
				const content = asObject(asObject(response)?.content)
				if (content?.["application/json"] === undefined) continue
				content["application/json"] = {
					schema: { $ref: `#/components/schemas/${ERROR_ENVELOPE_SCHEMA_NAME}` },
				}
			}
		}
	}
}

/**
 * Mirrors the runtime envelope from `packages/domain/src/http/v2/public-error.ts`.
 * `openapi-ios.test.ts` asserts this stays a superset of the real one.
 */
function errorEnvelopeSchema(): JsonObject {
	const string = (description: string) => ({ type: "string", description })
	return {
		type: "object",
		title: "Error",
		description: "Every Maple API failure returns this envelope. Branch on `error._tag`.",
		required: ["error"],
		properties: {
			error: {
				type: "object",
				required: ["_tag", "type", "code", "title", "message", "retryable", "recovery"],
				properties: {
					_tag: string("Stable semantic error tag. Branch on this exact value."),
					type: string("Coarse error class, e.g. `authentication_error`."),
					code: string("Stable public integration key, e.g. `invalid_credentials`."),
					title: string("Short human-readable summary, safe to show in UI."),
					message: string("Human-readable detail, safe to show in UI."),
					retryable: {
						type: "boolean",
						description: "Whether retrying the same request may succeed.",
					},
					recovery: string("Suggested recovery action, e.g. `reauthenticate` or `retry`."),
					retry_after_seconds: {
						type: "number",
						description: "Seconds to wait before retrying, when the server suggests one.",
					},
					retry_at: string("Absolute time after which a retry is permitted."),
					param: string("The request parameter at fault, for validation failures."),
					details: {
						type: "object",
						additionalProperties: {
							oneOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
						},
						description:
							"Safe, failure-specific scalar values, e.g. an upstream provider's HTTP status.",
					},
				},
			},
		},
	}
}

/**
 * Pass 3b: one Swift type per domain schema.
 *
 * Effect registers a component per *annotation site*, so a domain schema such
 * as `AlertSignalType` that is re-annotated on the incident, the check, and the
 * rule arrives as `_maple_AlertSignalType`, `_maple_AlertSignalType_2`,
 * `_maple_AlertSignalType_3`, identical but for `description`/`examples`.
 * Left alone, the generator emits three unrelated Swift types and every
 * comparison across them needs a raw-value round trip.
 *
 * This used to compare `enum` arrays only, which was enough while Effect
 * reused one component for a plain branded string. As of 4.0.0-rc.111 it
 * numbers those too, and sometimes emits *only* numbered copies with no
 * unsuffixed base to merge into, so the comparison is now structural
 * (everything but `description`/`examples`) and the canonical name is promoted
 * out of the lowest-numbered copy when no base exists.
 *
 * A group whose members genuinely differ is left alone; the `_\d+` suffix
 * would then survive into the spec and `openapi-ios.test.ts` fails, which is
 * the right outcome: two different schemas sharing a base name is a domain
 * problem, not something to paper over here.
 */
function mergeDuplicateComponents(doc: JsonObject): void {
	const schemas = asObject(asObject(doc.components)?.schemas) ?? {}

	/**
	 * Structural identity: what makes two annotation sites the same Swift type.
	 *
	 * `title` is documentation, not structure: `_maple_OrgId` titled
	 * "Organization ID" on one endpoint and "Org ID" on another is one brand
	 * described twice, and giving the app two types for it helps nobody. The
	 * canonical copy keeps its own title.
	 */
	const identity = (schema: JsonObject): string => {
		const { description: _description, examples: _examples, title: _title, ...rest } = schema
		return encodeJson(sortKeysDeep(rest))
	}

	const groups = new Map<string, Array<{ readonly name: string; readonly index: number }>>()
	for (const name of Object.keys(schemas)) {
		const match = /^(.+)_(\d+)$/.exec(name)
		if (match === null) continue
		const base = match[1]
		const index = Number(match[2])
		if (base === undefined || !Number.isFinite(index)) continue
		const group = groups.get(base) ?? []
		group.push({ name, index })
		groups.set(base, group)
	}

	const aliases = new Map<string, string>()
	const renames = new Map<string, string>()

	for (const [base, numbered] of groups) {
		const members = [...numbered]
			.sort((a, b) => Num.subtract(a.index, b.index))
			.map((entry) => entry.name)
		const baseSchema = asObject(schemas[base])
		const all = baseSchema === undefined ? members : [base, ...members]
		const candidates = all.map((name) => asObject(schemas[name]))
		const first = candidates[0]
		if (first === undefined || candidates.some((candidate) => candidate === undefined)) continue
		const canonicalIdentity = identity(first)
		if (candidates.some((candidate) => identity(candidate as JsonObject) !== canonicalIdentity)) continue

		// The base wins when it exists; otherwise the lowest-numbered copy is
		// promoted into the unsuffixed name so the Swift type reads as the domain
		// type rather than as a numbered accident.
		const canonical = baseSchema === undefined ? members[0] : base
		if (canonical === undefined) continue
		if (baseSchema === undefined) renames.set(canonical, base)
		for (const name of all) {
			if (name === canonical) continue
			aliases.set(name, base)
		}
	}

	const rewrite = (node: JsonValue | undefined): void => {
		if (Array.isArray(node)) {
			for (const entry of node) rewrite(entry)
			return
		}
		const object = asObject(node)
		if (object === undefined) return
		const ref = asString(object.$ref)
		if (ref !== undefined) {
			const name = componentNameFromRef(ref)
			const target = name === undefined ? undefined : (aliases.get(name) ?? renames.get(name))
			if (target !== undefined) object.$ref = `#/components/schemas/${target}`
		}
		for (const value of Object.values(object)) rewrite(value)
	}

	rewrite(doc)
	for (const [from, to] of renames) {
		const schema = schemas[from]
		if (schema === undefined) continue
		schemas[to] = schema
		delete schemas[from]
	}
	for (const name of aliases.keys()) delete schemas[name]
}

/**
 * Pass 3c: `DashboardEncoded` becomes `Dashboard`.
 *
 * Effect names a schema's encoded side `<Identifier>Encoded` when it renames
 * keys (`Schema.encodeKeys`), which is the only side this document has. The
 * app should see the resource name, so the suffix is dropped unless that
 * would collide with an existing component.
 */
function renameEncodedComponents(doc: JsonObject): void {
	const schemas = asObject(asObject(doc.components)?.schemas) ?? {}
	const renames = new Map<string, string>()
	for (const name of Object.keys(schemas)) {
		const base = /^(.+)Encoded$/.exec(name)?.[1]
		if (base !== undefined && schemas[base] === undefined) renames.set(name, base)
	}

	const rewrite = (node: JsonValue | undefined): void => {
		if (Array.isArray(node)) {
			for (const entry of node) rewrite(entry)
			return
		}
		const object = asObject(node)
		if (object === undefined) return
		const ref = asString(object.$ref)
		const name = ref === undefined ? undefined : componentNameFromRef(ref)
		const target = name === undefined ? undefined : renames.get(name)
		if (target !== undefined) object.$ref = `#/components/schemas/${target}`
		for (const value of Object.values(object)) rewrite(value)
	}

	rewrite(doc)
	for (const [from, to] of renames) {
		schemas[to] = schemas[from]
		delete schemas[from]
	}
}

/** Pass 4a: drop components no longer reachable from the pruned paths. */
function sweepUnreachableSchemas(doc: JsonObject): void {
	const schemas = asObject(asObject(doc.components)?.schemas) ?? {}
	const reachable = new Set<string>()

	const walk = (node: JsonValue | undefined): void => {
		if (Array.isArray(node)) {
			for (const entry of node) walk(entry)
			return
		}
		const object = asObject(node)
		if (object === undefined) return

		const ref = asString(object.$ref)
		if (ref !== undefined) {
			const name = componentNameFromRef(ref)
			if (name !== undefined && !reachable.has(name)) {
				reachable.add(name)
				walk(schemas[name])
			}
		}
		for (const value of Object.values(object)) walk(value)
	}

	walk(doc.paths)

	for (const name of Object.keys(schemas)) {
		if (!reachable.has(name)) delete schemas[name]
	}

	const dangling = [...reachable].filter((name) => schemas[name] === undefined)
	if (dangling.length > 0) {
		console.error(`Pruned spec has dangling $refs: ${dangling.join(", ")}.`)
		process.exit(1)
	}
}

function componentNameFromRef(ref: string): string | undefined {
	const prefix = "#/components/schemas/"
	return ref.startsWith(prefix) ? ref.slice(prefix.length) : undefined
}

/** Pass 4b: deterministic key order, so `--check` is byte-stable. */
function sortKeysDeep(node: JsonValue | undefined): JsonValue | undefined {
	if (Array.isArray(node)) return node.map(sortKeysDeep) as ReadonlyArray<JsonValue>
	const object = asObject(node)
	if (object === undefined) return node

	const sorted: JsonObject = {}
	for (const key of Object.keys(object).sort()) sorted[key] = sortKeysDeep(object[key])
	return sorted
}

function summarize(doc: JsonObject): { pathCount: number; schemaCount: number } {
	return {
		pathCount: Object.keys(asObject(doc.paths) ?? {}).length,
		schemaCount: Object.keys(asObject(asObject(doc.components)?.schemas) ?? {}).length,
	}
}

function byteSize(text: string): string {
	return `${Num.round(Num.divideUnsafe(Buffer.byteLength(text, "utf8"), 1024), 0)} KB`
}
