// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Shared steps for the editor's story and scene tests: entering the page on fixture reads (as the
 * Foldkit scene tests' `loaded` did), reading what it issued, and drawing a Model.
 */
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import type {
	StatusPageConfig,
	V2StatusPage,
	V2StatusPageComponent,
	V2StatusPageCustomDomain,
	V2StatusPageIncident,
} from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { statusPageOrgKey } from "@maple/domain/status-page"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope } from "effect"
import { ORG as ALERT_ORG } from "../../../../page/kit/alert-test-rows"
import { component, statusPage, statusPageConfig } from "../../../../page/status-pages/shared/test-pages"
import { ADMIN, customDomain, EDITOR_NOW } from "../editor-states"
import { ComputeEditorOrgKey, FetchEditorPreview, ReadEditorClock, WaitEditorPreview } from "./commands-local"
import { Navigate } from "../../../app-requests"
import { EditorPageNoDeps } from "./EditorPage"
import { EDITOR_MONITORS, editorFixtureProps } from "./fixtures"
import { resolveView } from "./location"
import { EditorMessage as Msg } from "./messages"
import type { EditorModel } from "./model"

export const ORG = ALERT_ORG
export const KEY = await Effect.runPromise(statusPageOrgKey(ORG))
export const NOW = EDITOR_NOW

export const { role } = HtmlLocator
export const text = Locator.text

export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const DEFAULT_COMPONENTS = [component(1), component(2), component(3)]

/** What the page reads, as the Foldkit scene tests' `loaded` took it. */
export type Fixture = Readonly<{
	tab?: string
	section?: string
	rawPageId?: string
	page?: V2StatusPage
	grants?: ReadonlyArray<Policy.Permission>
	components?: ReadonlyArray<V2StatusPageComponent>
	incidents?: ReadonlyArray<V2StatusPageIncident>
	monitorsFail?: boolean
	componentsFail?: boolean
	config?: StatusPageConfig
	configFail?: boolean
	/** The config read not answered yet. */
	configPending?: boolean
	/** A read failed, or has not answered yet (scenes only). */
	incidentsFail?: boolean
	incidentsPending?: boolean
	componentsPending?: boolean
	customDomainFail?: boolean
	customDomain?: V2StatusPageCustomDomain
	/** The org key not derived yet. */
	withoutKey?: boolean
	/** The viewer's zone; UTC by default. */
	timeZone?: string
}>

export const propsOf = (fixture: Fixture) => {
	const props = editorFixtureProps(ORG, {})
	return {
		...props,
		context: { ...props.context, timeZone: fixture.timeZone ?? "UTC" },
		pageId: fixture.rawPageId ?? props.pageId,
		search: { view: fixture.tab, section: fixture.section },
	}
}

const isAdvanced = (fixture: Fixture) => {
	const location = resolveView({ view: fixture.tab, section: fixture.section })
	return location.tab === "settings" && location.section === "advanced"
}

/** The editor entered on `fixture`'s reads, answered in the order the Foldkit test answered them. */
export const entered = (fixture: Fixture = {}) => {
	const s = Story.start(EditorPageNoDeps, propsOf(fixture))
	s.resolve(ReadEditorClock, Msg.ReadClock({ nowMs: NOW }))
	if (fixture.withoutKey === true) s.keepPending(ComputeEditorOrgKey)
	else s.resolve(ComputeEditorOrgKey, Msg.ComputedOrgKey({ orgKey: KEY }))
	s.loaded("grants", fixture.grants ?? ADMIN)
	const page = fixture.page ?? statusPage()
	const components = fixture.components ?? DEFAULT_COMPONENTS
	s.loaded("page", page)
	if (fixture.componentsFail === true)
		s.loadFailed("components", toLoadFailure(new Error("components unavailable")))
	else s.loaded("components", components)
	s.loaded("incidents", fixture.incidents ?? [])
	if (fixture.monitorsFail === true)
		s.loadFailed("monitors", toLoadFailure(new Error("monitors unavailable")))
	else s.loaded("monitors", EDITOR_MONITORS)
	s.loaded("customDomain", fixture.customDomain ?? customDomain())
	if (isAdvanced(fixture)) {
		if (fixture.configPending === true) s.keepPending("config")
		else if (fixture.configFail === true)
			s.loadFailed("config", toLoadFailure(new Error("config unavailable")))
		else s.loaded("config", fixture.config ?? statusPageConfig(page, components))
	}
	// The location subscription's first reading, as at mount.
	const location = resolveView(propsOf(fixture).search)
	return s.send(Msg.ReadLocation({ tab: location.tab, section: location.section }))
}

export type Cursor = ReturnType<typeof entered>

/** The names of the Commands pending now, oldest first. */
export const pendingNames = (s: Cursor): ReadonlyArray<string> =>
	Arr.map(s.pending, (pending) => pending.command.name)

/** The args of the newest pending Command named `name`. */
export const argsOf = (s: Cursor, name: string): object | undefined => {
	const found = Arr.findLast(s.pending, (pending) => pending.command.name === name)
	const args = found._tag === "Some" ? found.value.command.args : undefined
	return typeof args === "object" && args !== null ? args : undefined
}

/** How many Commands named `name` are pending. */
export const countOf = (s: Cursor, name: string): number =>
	Arr.filter(s.pending, (pending) => pending.command.name === name).length

/** The toasts asked for, newest last. */
export const toastsOf = (s: Cursor): ReadonlyArray<object> =>
	Arr.flatMap(s.pending, (pending) =>
		pending.command.name === "app/ShowToast" &&
		typeof pending.command.args === "object" &&
		pending.command.args !== null
			? [pending.command.args]
			: [],
	)

/** The navigations asked for, newest last. */
export const navigationsOf = (s: Cursor): ReadonlyArray<object> =>
	Arr.flatMap(s.pending, (pending) =>
		pending.command.name === "app/Navigate" &&
		typeof pending.command.args === "object" &&
		pending.command.args !== null
			? [pending.command.args]
			: [],
	)

/** The reads a scene starts from, by query name. */
type GivenReads = {
	page: V2StatusPage
	grants: ReadonlyArray<Policy.Permission>
	incidents?: ReadonlyArray<V2StatusPageIncident>
	customDomain?: V2StatusPageCustomDomain
	components?: ReadonlyArray<V2StatusPageComponent>
	monitors?: typeof EDITOR_MONITORS
	config?: StatusPageConfig
}

/** A scene of `model` over `fixture`'s reads, to read what the page draws. */
export const drawn = (model: EditorModel, fixture: Fixture = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(EditorPageNoDeps, propsOf(fixture))
		const page = fixture.page ?? statusPage()
		const components = fixture.components ?? DEFAULT_COMPONENTS
		// An address that is not a page id reads nothing but the session.
		if (fixture.rawPageId !== undefined) {
			s.given(model, { grants: fixture.grants ?? ADMIN })
			return s
		}
		const given: GivenReads = { page, grants: fixture.grants ?? ADMIN }
		if (fixture.incidentsFail !== true && fixture.incidentsPending !== true)
			given.incidents = fixture.incidents ?? []
		if (fixture.customDomainFail !== true) given.customDomain = fixture.customDomain ?? customDomain()
		if (fixture.componentsFail !== true && fixture.componentsPending !== true)
			given.components = components
		if (fixture.monitorsFail !== true) given.monitors = EDITOR_MONITORS
		if (isAdvanced(fixture) && fixture.configFail !== true && fixture.configPending !== true)
			given.config = fixture.config ?? statusPageConfig(page, components)
		s.given(model, given)
		if (fixture.componentsFail === true)
			s.loadFailed("components", toLoadFailure(new Error("components unavailable")))
		if (fixture.monitorsFail === true)
			s.loadFailed("monitors", toLoadFailure(new Error("monitors unavailable")))
		if (isAdvanced(fixture) && fixture.configFail === true)
			s.loadFailed("config", toLoadFailure(new Error("config unavailable")))
		if (isAdvanced(fixture) && fixture.configPending === true) s.keepPending("config")
		if (fixture.incidentsFail === true) s.loadFailed("incidents", toLoadFailure(new Error("down")))
		if (fixture.incidentsPending === true) s.keepPending("incidents")
		if (fixture.componentsPending === true) s.keepPending("components")
		if (fixture.customDomainFail === true)
			s.loadFailed("customDomain", toLoadFailure(new Error("unreachable")))
		return s
	})

/** A story's Model drawn over the same reads. */
export const drawnStory = (s: Cursor, fixture: Fixture = {}) => drawn(s.model, fixture)

/** A navigation asked for is the root's to carry out: acknowledged, it no longer holds the story. */
export const acknowledgeNavigations = (s: Cursor) =>
	Arr.some(s.pending, (pending) => pending.command.name === "app/Navigate") ? s.keepPending(Navigate) : s

const settleOnce = (s: Cursor): boolean => {
	const next = Arr.head(s.pending)
	if (next._tag === "None") return false
	const command = next.value.command
	const generation = (args: unknown) =>
		typeof args === "object" &&
		args !== null &&
		"generation" in args &&
		typeof args.generation === "number"
			? args.generation
			: 0
	switch (command.name) {
		case "statusPageEditor/ReadClock":
			s.resolve(ReadEditorClock, Msg.ReadClock({ nowMs: NOW }))
			return true
		case "statusPageEditor/WaitPreview":
			s.resolve(WaitEditorPreview, Msg.ElapsedPreviewDebounce({ generation: generation(command.args) }))
			return true
		case "statusPageEditor/Preview":
			s.resolve(FetchEditorPreview, Msg.FailedFetchPreview({ generation: generation(command.args) }))
			return true
		default:
			return false
	}
}

/** The clock, the preview's pause and its read answered until none is left, so `given` may replace the Model. */
export const settled = (s: Cursor): Cursor => {
	const rounds = Arr.makeBy(8, () => null)
	Arr.forEach(rounds, () => {
		settleOnce(s)
	})
	return s
}
