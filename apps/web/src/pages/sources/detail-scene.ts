// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/sources/$sourceId` in an HtmlScene on fixture reads, for its scene and grants tests. */
import type { V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import { Array as Arr, Effect, Option } from "effect"
import type { SourceTab } from "../../route/search"
import type { DetailAnswers } from "./detail-states"
import { detailFixtureProps } from "./detail-fixtures"
import { DETAIL_SOURCES } from "./detail-fixture-data"
import { SOURCES_NOW } from "./fixture-data"
import { SourceDetailPageNoDeps } from "./detail/SourceDetailPage"
import type { SourceDetailModel } from "./detail/def"

export { button, link, run, text } from "./list-scene"

export type DetailGiven = Readonly<{
	source: V2Source | null
	tab?: SourceTab
	/** The list's rows (every fixture source by default); `null` keeps it pending. */
	list?: ReadonlyArray<V2Source> | null
	grants?: ReadonlyArray<Policy.Permission>
	model?: Partial<SourceDetailModel>
}>

export const initialModel = (fields: Partial<SourceDetailModel> = {}): SourceDetailModel => ({
	nowMs: SOURCES_NOW,
	busy: null,
	rollOpen: false,
	deleteOpen: false,
	revealed: null,
	chart: Chart.init(),
	removing: false,
	...fields,
})

/** The reads a step leaves pending unless it answers them: the usage, the chart host and theme, a status. */
const REST = ["usage", "chartRuntime", "themeColors", "aws", "gcp"] as const

const isOn = (queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>, name: string) =>
	Arr.some(queryInfo, (entry) => entry.name === name && entry.args !== undefined)

/** The page at the source's route, on a session holding `grants`, its list answered. */
export const givenDetail = (options: DetailGiven) =>
	Effect.gen(function* () {
		const answers: DetailAnswers = {
			source: options.source,
			...Option.match(Option.fromUndefinedOr(options.tab), {
				onNone: () => undefined,
				onSome: (tab) => ({ tab }),
			}),
			grants: options.grants ?? Policy.allPermissions,
		}
		const s = yield* HtmlScene.make(SourceDetailPageNoDeps, detailFixtureProps("org_scene", answers))
		s.given(initialModel(options.model), { grants: options.grants ?? Policy.allPermissions })
		const list = options.list === undefined ? DETAIL_SOURCES : options.list
		if (list !== null) s.loaded("list", list)
		Arr.forEach(REST, (name) => isOn(s.queryInfo, name) && s.keepPending(name))
		return s
	})

/** The page's logic at the source's route, its list (and grants) answered, for steps that send messages. */
export const storyDetail = (options: DetailGiven) =>
	Effect.gen(function* () {
		const answers: DetailAnswers = {
			source: options.source,
			...Option.match(Option.fromUndefinedOr(options.tab), {
				onNone: () => undefined,
				onSome: (tab) => ({ tab }),
			}),
			grants: options.grants ?? Policy.allPermissions,
		}
		const s = yield* Story.make(SourceDetailPageNoDeps, detailFixtureProps("org_scene", answers))
		s.given(initialModel(options.model), { grants: options.grants ?? Policy.allPermissions })
		const list = options.list === undefined ? DETAIL_SOURCES : options.list
		if (list !== null) s.loaded("list", list)
		Arr.forEach(REST, (name) => isOn(s.queryInfo, name) && s.keepPending(name))
		return s
	})

/** The args of each Command a step left pending. */
export const argsOf = (
	s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>,
) => Arr.map(s.pending, (pending) => pending.command.args)
