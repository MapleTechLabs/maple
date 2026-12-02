// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The AWS card's Story and HtmlScene on a case, shared by its behaviour and grants tests. */
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Record as Rec, type Scope } from "effect"
import { awsProps, seededAwsCard } from "./aws-fixtures"
import type { AwsIngestAnswer } from "./aws-model"
import type { AwsCase } from "./aws-states"

export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
export const text = (value: string) => Locator.text(value)
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

export const argsOf = (
	s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>,
) => Arr.map(s.pending, (pending) => pending.command.args)

/** The case's ingest answers as the card's one ingest query holds them. */
const ingestsOf = (c: AwsCase): Readonly<Record<string, AwsIngestAnswer>> =>
	Rec.fromEntries(
		Arr.map(Rec.toEntries(c.ingest ?? {}), ([id, slot]): readonly [string, AwsIngestAnswer] => [
			id,
			"ok" in slot ? { _tag: "Read", ingest: slot.ok } : { _tag: "Failed", failure: slot.failed },
		]),
	)

/** A verified streaming connection: the card reads its ingest. */
const hasStreams = (c: AwsCase) =>
	c.status !== undefined &&
	"ok" in c.status &&
	Arr.some(c.status.ok.connections, (entry) => entry.verified_at !== null && entry.metric_stream !== null)

export const story = (c: AwsCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededAwsCard(c), awsProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		if (c.setup?.answer !== undefined && "ok" in c.setup.answer) s.loaded("setup", c.setup.answer.ok)
		if (c.ingest !== undefined) s.loaded("ingests", ingestsOf(c))
		else if (hasStreams(c)) s.keepPending("ingests")
		return s
	})

export const given = (c: AwsCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededAwsCard(c), awsProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		if (c.setup?.answer !== undefined && "ok" in c.setup.answer) s.loaded("setup", c.setup.answer.ok)
		if (c.ingest !== undefined) s.loaded("ingests", ingestsOf(c))
		return s
	})
