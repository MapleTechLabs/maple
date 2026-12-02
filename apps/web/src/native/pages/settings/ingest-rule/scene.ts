// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The ingest rule editor in a Story or an HtmlScene on fixture reads, for its story and grants tests. */
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import type { V2IngestRule, V2IngestRulePreview, V2IngestRuleStats } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import type { IngestRuleNewSearch } from "../../../../route/search"
import { ingestRuleFixtureProps } from "./fixtures"
import { IngestRulePageNoDeps } from "./IngestRulePage"
import { INGEST_RULE_ENTRY, type IngestRuleModel } from "./model"
import type { LogSample, Samples } from "./preview"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string, exact = false) => Locator.text(value, { exact })
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const textbox = (name: string | RegExp) => HtmlLocator.role("textbox", { name })
export const combobox = (name: string | RegExp) => HtmlLocator.role("combobox", { name })

export const ORG = "org_acme"
export const ENGINEER = Policy.grantsOf(["org:engineer"])

export const log = (severityText: string, body: string): LogSample => ({
	serviceName: "checkout",
	body,
	severityNumber: 0,
	severityText,
	traceId: "",
	logAttributes: {},
	resourceAttributes: {},
})

export const logs = (rows: ReadonlyArray<LogSample>): Samples => ({ _tag: "logs", rows })

export type Given = Readonly<{
	/** The URL's rule id; absent opens `/rules/new` with `search`. */
	ruleId?: string
	search?: typeof IngestRuleNewSearch.Type
	/** `"pending"`: the session has not answered. */
	grants?: ReadonlyArray<Policy.Permission> | "pending"
	rule?: V2IngestRule
	samples?: Samples
	impact?: V2IngestRuleStats | { readonly failed: LoadFailure }
	estimate?: V2IngestRulePreview | { readonly failed: LoadFailure }
	model?: Partial<IngestRuleModel>
}>

const propsOf = (options: Given) =>
	ingestRuleFixtureProps(ORG, { ruleId: options.ruleId, search: options.search ?? {} })

type Steps = {
	readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>
}

const QueryArgs = Schema.Record(Schema.String, Schema.Unknown)
type QueryArgs = typeof QueryArgs.Type
const decodeArgs = Schema.decodeUnknownOption(QueryArgs)

/** A query's args now; `undefined` while it is off. */
export const queryArgs = (s: Steps, name: string): QueryArgs | undefined =>
	Option.getOrUndefined(
		Option.flatMap(
			Arr.findFirst(s.queryInfo, (query) => query.name === name),
			(query) => decodeArgs(query.args),
		),
	)

const isOn = (s: Steps, name: string) => queryArgs(s, name) !== undefined

const seeded = (options: Given) => ({ ...INGEST_RULE_ENTRY, ...options.model })
const grantsGiven = (options: Given) =>
	options.grants === "pending" ? {} : { grants: options.grants ?? ENGINEER }

/** The editor drawn, every read answered as `options` says (unsaid reads stay pending). */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(IngestRulePageNoDeps, propsOf(options))
		s.given(seeded(options), grantsGiven(options))
		if (options.grants === "pending") s.keepPending("grants")
		const keys = (name: "spanKeys" | "logKeys" | "resourceKeys") => {
			if (isOn(s, name)) s.loaded(name, [])
		}
		keys("spanKeys")
		keys("logKeys")
		keys("resourceKeys")
		s.loaded("services", [])
		// In the order the reads turn on: the rule first, then what reads its draft.
		if (isOn(s, "rule")) {
			if (options.rule === undefined) s.keepPending("rule")
			else s.loaded("rule", options.rule)
		}
		if (isOn(s, "samples")) {
			if (options.samples === undefined) s.keepPending("samples")
			else s.loaded("samples", options.samples)
		}
		if (isOn(s, "impact")) {
			const impact = options.impact
			if (impact === undefined) s.keepPending("impact")
			else if ("failed" in impact) s.loadFailed("impact", impact.failed)
			else s.loaded("impact", impact)
		}
		if (isOn(s, "estimate")) {
			const estimate = options.estimate
			if (estimate === undefined) s.keepPending("estimate")
			else if ("failed" in estimate) s.loadFailed("estimate", estimate.failed)
			else s.loaded("estimate", estimate)
		}
		return s
	})

/** The same editor as a Story, to send messages and read the Model, its reads and requests. */
export const story = (options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(IngestRulePageNoDeps, propsOf(options))
		s.given(seeded(options), grantsGiven(options))
		if (options.grants === "pending") s.keepPending("grants")
		const keys = (name: "spanKeys" | "logKeys" | "resourceKeys") => {
			if (isOn(s, name)) s.loaded(name, [])
		}
		keys("spanKeys")
		keys("logKeys")
		keys("resourceKeys")
		s.loaded("services", [])
		// In the order the reads turn on: the rule first, then what reads its draft.
		if (isOn(s, "rule")) {
			if (options.rule === undefined) s.keepPending("rule")
			else s.loaded("rule", options.rule)
		}
		if (isOn(s, "samples")) {
			if (options.samples === undefined) s.keepPending("samples")
			else s.loaded("samples", options.samples)
		}
		if (isOn(s, "impact")) {
			const impact = options.impact
			if (impact === undefined) s.keepPending("impact")
			else if ("failed" in impact) s.loadFailed("impact", impact.failed)
			else s.loaded("impact", impact)
		}
		if (isOn(s, "estimate")) {
			const estimate = options.estimate
			if (estimate === undefined) s.keepPending("estimate")
			else if ("failed" in estimate) s.loadFailed("estimate", estimate.failed)
			else s.loaded("estimate", estimate)
		}
		return s
	})

/** The first request the page has waiting: its arguments. */
export const argsOf = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>
}) => s.pending[0]?.command.args

const encodeArgs = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

type EditorStory = Effect.Success<ReturnType<typeof story>>

/** Sends `message`, keeping pending the reads its edit moved to new args (the preview and the count). */
export const edit = (s: EditorStory, message: Parameters<EditorStory["send"]>[0]) => {
	const before = { samples: queryArgs(s, "samples"), estimate: queryArgs(s, "estimate") }
	s.send(message)
	const moved = (name: "samples" | "estimate") => {
		const now = queryArgs(s, name)
		return now !== undefined && encodeArgs(now) !== encodeArgs(before[name] ?? null)
	}
	if (moved("samples")) s.keepPending("samples")
	if (moved("estimate")) s.keepPending("estimate")
	return s
}
