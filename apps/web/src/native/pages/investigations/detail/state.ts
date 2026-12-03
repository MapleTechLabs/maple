// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigation page's Model and the values its update and view read off it. */
import { makeChatSessionId } from "@maple/domain/chat-session"
import { InvestigationId } from "@maple/domain/http"
import type { V2Investigation } from "@maple/domain/http/v2"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { AREA_CHART_TOKENS } from "@maple/views/charts/area-chart"
import { BAR_CHART_TOKENS } from "@maple/views/charts/bar-chart"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { ChatModel, type ReadOnly } from "../conversation/chat-model"
import { chatInit } from "../conversation/chat-step"
import type { ChatStep } from "../conversation/chat-update"
import { breadcrumbLabel, openActionIndexOf, type Tab, tabOf } from "./derive"
import { graphOf, placeCanvas } from "./graph"
import {
	type InvestigationContext,
	investigationNoun,
	investigationSuggestions,
} from "./investigation-context"
import { AgentTargetSchema } from "./messages"
import type { Sync } from "./queries"
import { investigationHeadline } from "@maple/web-data/investigations/display"
import type { InvestigationSearch } from "../../../../route/search"

export const InvestigationModel = Schema.Struct({
	/** The wall clock: a running pass's elapsed time counts up from it. */
	nowMs: Schema.Number,
	busy: Schema.NullOr(Schema.Literals(["resolve", "restart"])),
	/** "Fix in Claude Code": the remembered agent, and the origin the prompt links back to. */
	handoff: Schema.Struct({ target: AgentTargetSchema, origin: Schema.String }),
	canvas: Canvas.Model,
	/** Bumped by Try again: the live row is read again on a fresh scoped collection. */
	syncAttempt: Schema.Number,
	/** The Chat and Transcript tabs' thread, once one opened. */
	chat: Schema.NullOr(ChatModel),
	/** The report card's sheet: the action its rows opened, from local state. */
	reportActionIndex: Schema.NullOr(Schema.Number),
	isReportSheetOpen: Schema.Boolean,
})
export type InvestigationModel = typeof InvestigationModel.Type

export const ENTRY_MODEL: InvestigationModel = {
	nowMs: 0,
	busy: null,
	handoff: { target: "claude-code", origin: "" },
	canvas: Canvas.init({ minZoom: 0.3, maxZoom: 1.4, fitOnInit: Option.none() }),
	syncAttempt: 0,
	chat: null,
	reportActionIndex: null,
	isReportSheetOpen: false,
}

export const CHAT_CHART_TOKENS: ReadonlyArray<string> = Arr.dedupe([
	...AREA_CHART_TOKENS,
	...BAR_CHART_TOKENS,
])

export const decodeId = Schema.decodeUnknownOption(InvestigationId)

type Search = typeof InvestigationSearch.Type
type SyncRead = AsyncResult.AsyncResult<Sync>

/** The page's state: loading, missing (an id that is no investigation's), stalled, or ready. */
export type PageSync = Readonly<{ _tag: "Loading" }> | Sync

export const syncOf = (id: string, read: SyncRead): PageSync =>
	Option.isNone(decodeId(id))
		? { _tag: "Missing" }
		: AsyncResult.isSuccess(read)
			? // Try again after a stall reads a fresh shape: loading until it answers.
				read.waiting && read.value._tag === "Failed"
				? { _tag: "Loading" }
				: read.value
			: AsyncResult.isFailure(read)
				? { _tag: "Failed" }
				: { _tag: "Loading" }

export const investigationOf = (id: string, read: SyncRead): Option.Option<V2Investigation> => {
	const sync = syncOf(id, read)
	return sync._tag === "Ready" ? Option.some(sync.investigation) : Option.none()
}

export const breadcrumbsOf = (sync: PageSync): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Investigations", href: "/investigations" },
	{
		label:
			sync._tag === "Ready"
				? breadcrumbLabel(investigationHeadline(sync.investigation))
				: sync._tag === "Missing"
					? "Not found"
					: sync._tag === "Failed"
						? "Error"
						: "Loading…",
	},
]

/** The camera is the reader's again: a new graph, or the fit button. */
export const replaceCanvas = (canvas: Canvas.Model, investigation: V2Investigation, timeZone: string) =>
	placeCanvas({ ...canvas, movedByUser: false }, graphOf(investigation, timeZone))

/** The canvas holds the sheet: it opens only on Overview, for an action the graph drew. */
export const openActionOf = (search: Search, investigation: V2Investigation, timeZone: string) => {
	const index = openActionIndexOf(search)
	return tabOf(search) !== "overview" || index === null
		? null
		: Option.getOrNull(
				Arr.findFirst(
					Arr.flatMap(graphOf(investigation, timeZone).nodes, (node) =>
						node.type === "action" ? [node.data] : [],
					),
					(action) => action.index === index,
				),
			)
}

/** The action `?action=` names, whatever the tab: the sheet's content while it closes. */
export const namedActionOf = (search: Search, investigation: V2Investigation, timeZone: string) => {
	const index = openActionIndexOf(search)
	return index === null
		? null
		: Option.getOrNull(
				Arr.findFirst(
					Arr.flatMap(graphOf(investigation, timeZone).nodes, (node) =>
						node.type === "action" ? [node.data] : [],
					),
					(action) => action.index === index,
				),
			)
}

/** The subject as the starter suggestions read it. */
export const contextOf = (investigation: V2Investigation): InvestigationContext => {
	const { subject, snapshot } = investigation
	const kind =
		subject.type === "freeform"
			? "freeform"
			: subject.type === "fix_verification"
				? "error"
				: subject.incident_kind
	const signalType = Option.filter(
		Option.flatMapNullishOr(
			Arr.findFirst(snapshot.facts, (fact) => Str.toLowerCase(fact.label) === "signal"),
			(fact) => fact.value,
		),
		(value) => value !== "",
	)
	return {
		kind,
		title: snapshot.title,
		...Option.match(signalType, { onNone: () => undefined, onSome: (value) => ({ signalType: value }) }),
		...(snapshot.scope ? { scope: snapshot.scope } : undefined),
		...(investigation.report ? { aiSuspectedCause: investigation.report.suspectedCause } : undefined),
	}
}

export const suggestionsOf = (investigation: V2Investigation): ReadonlyArray<string> =>
	investigationSuggestions(contextOf(investigation))

export const placeholderOf = (investigation: V2Investigation): string =>
	`Ask about this ${investigationNoun(contextOf(investigation).kind)}…`

const readOnlyOf = (tab: Tab, investigation: V2Investigation): ReadOnly =>
	tab === "transcript" ? "transcript" : investigation.status === "resolved" ? "resolved" : null

/**
 * Mounts the thread (session `<orgId>:inv-<investigation id>`) the first time a conversation tab
 * shows, and keeps its read-only reading in step with the tab: one thread serves Chat and Transcript.
 * `null` when nothing changes.
 */
export const followConversation = (
	chat: ChatModel | null,
	orgId: string,
	search: Search,
	investigation: Option.Option<V2Investigation>,
): ChatStep | null => {
	const tab = tabOf(search)
	if ((tab !== "chat" && tab !== "transcript") || Option.isNone(investigation)) return null
	const readOnly = readOnlyOf(tab, investigation.value)
	if (chat !== null)
		return chat.readOnly === readOnly
			? null
			: { model: { ...chat, readOnly }, commands: [], silent: [], toast: null }
	return chatInit(makeChatSessionId(orgId, `inv-${investigation.value.id}`), readOnly)
}

/** The scroller shows once the thread has a turn or the report leads it: then the services are read. */
export const wantsKnownServices = (chat: ChatModel | null, investigation: Option.Option<V2Investigation>) =>
	chat !== null &&
	Option.isSome(investigation) &&
	(investigation.value.report !== null || chat.messages.length > 0)
