// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The status page editor on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import { StatusPagePublicId } from "@maple/domain/http/v2"
import type {
	StatusPageConfig,
	V2StatusPage,
	V2StatusPageComponent,
	V2StatusPageCustomDomain,
	V2StatusPageIncident,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { STATUS_PAGE_PRESET_DEFAULTS } from "@maple/domain/status-page"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { downMonitor, httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import { component, statusPage, statusPageConfig } from "../../../../page/status-pages/shared/test-pages"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ListMonitors } from "../../../queries/alerts-core"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	ListStatusPageComponents,
	ListStatusPageIncidents,
	RetrieveStatusPage,
	RetrieveStatusPageConfig,
	RetrieveStatusPageCustomDomain,
} from "../../../queries/status-pages"
import { STATUS_PAGE_BASE_URL } from "../api"
import {
	ADMIN,
	customDomain,
	EDITOR_INCIDENTS,
	EDITOR_NOW,
	EDITOR_ORG_KEY,
	type EditorCase,
	type EditorStep,
} from "../editor-states"
import * as A from "./access"
import {
	FetchEditorPreview,
	RefreshEditorReads,
	RetryEditorReads,
	TrackEditorMonitorCreated,
} from "./commands-local"
import * as W from "./commands-writes"
import * as C from "./components"
import type { EditorProps, EditorQueries } from "./def"
import * as D from "./domain-json"
import { readLocation } from "./core"
import { seededEditorPage } from "./EditorPage"
import * as I from "./incidents"
import { type EditorModel, editorInitial } from "./model"
import { type Ctx, locationOf } from "./reads"
import { withSheet } from "./sheet"
import * as S from "./settings"

export const EDITOR_PUBLIC_ID = Schema.encodeSync(StatusPagePublicId)(statusPage().id)
export const DEFAULT_COMPONENTS: ReadonlyArray<V2StatusPageComponent> = [
	component(1),
	component(2),
	component(3),
]
export const EDITOR_MONITORS: ReadonlyArray<V2UptimeMonitor> = [httpMonitor(), downMonitor()]

/** One read's answer: a value, a failure, or none yet (still loading). */
export type FixtureRead<A> =
	| Readonly<{ _tag: "Ok"; value: A }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| null

export type EditorReads = Readonly<{
	page: FixtureRead<V2StatusPage>
	components: FixtureRead<ReadonlyArray<V2StatusPageComponent>>
	incidents: FixtureRead<ReadonlyArray<V2StatusPageIncident>>
	monitors: FixtureRead<ReadonlyArray<V2UptimeMonitor>>
	customDomain: FixtureRead<V2StatusPageCustomDomain>
	config: FixtureRead<StatusPageConfig>
	grants: ReadonlyArray<Policy.Permission>
}>

const ok = <A>(value: A): FixtureRead<A> => ({ _tag: "Ok", value })
const failed = <A>(failure: LoadFailure): FixtureRead<A> => ({ _tag: "Failed", failure })

/** The token a case issues, whose suffix the page read then carries. */
const issuedSuffix = (c: EditorCase): string | null =>
	Arr.reduce(c.steps ?? [], null as string | null, (suffix, step) =>
		step._tag === "TokenIssued" ? step.suffix : suffix,
	)

/** A state's reads, as the API answers them for its page. */
export const editorReadsOf = (c: EditorCase): EditorReads => {
	const suffix = issuedSuffix(c)
	const basePage = c.page !== undefined && "ok" in c.page ? c.page.ok : statusPage()
	const page = suffix === null ? basePage : { ...basePage, break_glass_token_suffix: suffix }
	const listed = c.components === "pending" ? undefined : c.components
	const componentFailure = listed !== undefined && "failed" in listed ? listed.failed : null
	const components = listed === undefined || "failed" in listed ? DEFAULT_COMPONENTS : listed
	return {
		page: c.page === undefined ? null : "ok" in c.page ? ok(page) : failed(c.page.failed),
		components:
			c.components === "pending"
				? null
				: componentFailure !== null
					? failed(componentFailure)
					: ok(components),
		incidents: ok(c.incidents ?? EDITOR_INCIDENTS),
		monitors:
			c.monitorsFail === true ? failed(toLoadFailure(new Error("monitors down"))) : ok(EDITOR_MONITORS),
		customDomain:
			c.customDomain !== undefined && "failed" in c.customDomain
				? failed(c.customDomain.failed)
				: ok(c.customDomain ?? customDomain()),
		config:
			c.configFail === true
				? failed(toLoadFailure(new Error("config down")))
				: ok(statusPageConfig(page, components)),
		grants: c.grants ?? ADMIN,
	}
}

const effectOf = <A>(read: FixtureRead<A>): Effect.Effect<A, LoadFailure> =>
	read === null ? Effect.never : read._tag === "Ok" ? Effect.succeed(read.value) : Effect.fail(read.failure)

const resultOf = <A>(read: FixtureRead<A>): AsyncResult.AsyncResult<A, LoadFailure> =>
	read === null
		? AsyncResult.initial()
		: read._tag === "Ok"
			? AsyncResult.success(read.value)
			: AsyncResult.fail(read.failure)

const fixtureData = (reads: EditorReads) =>
	Layer.mergeAll(
		RetrieveStatusPage.toLayer(() => effectOf(reads.page)),
		ListStatusPageComponents.toLayer(() => effectOf(reads.components)),
		ListStatusPageIncidents.toLayer(() => effectOf(reads.incidents)),
		ListMonitors.toLayer(() => effectOf(reads.monitors)),
		RetrieveStatusPageCustomDomain.toLayer(() => effectOf(reads.customDomain)),
		RetrieveStatusPageConfig.toLayer(() => effectOf(reads.config)),
		ReadSessionGrants.toLayer(() => Effect.succeed(reads.grants)),
		FetchEditorPreview.toLayer(() => Effect.never),
		RetryEditorReads.toLayer(() => Effect.void),
		RefreshEditorReads.toLayer(() => Effect.void),
		TrackEditorMonitorCreated.toLayer(() => Effect.void),
		W.SaveEditorComponent.toLayer(() => Effect.never),
		W.ReorderEditorComponents.toLayer(() => Effect.never),
		W.DeleteEditorComponent.toLayer(() => Effect.never),
		W.CreateEditorMonitor.toLayer(() => Effect.never),
		W.AddEditorComponents.toLayer(() => Effect.never),
		W.CreateEditorIncident.toLayer(() => Effect.never),
		W.PostEditorIncidentUpdate.toLayer(() => Effect.never),
		W.PublishEditorIncident.toLayer(() => Effect.never),
		W.SaveEditorIncident.toLayer(() => Effect.never),
		W.DeleteEditorIncident.toLayer(() => Effect.never),
		W.SaveEditorSettings.toLayer(() => Effect.never),
		W.PublishEditorPage.toLayer(() => Effect.never),
		W.RotateEditorToken.toLayer(() => Effect.never),
		W.RevokeEditorToken.toLayer(() => Effect.never),
		W.SetEditorPassword.toLayer(() => Effect.never),
		W.SaveEditorVisibility.toLayer(() => Effect.never),
		W.RemoveEditorPassword.toLayer(() => Effect.never),
		W.ApplyEditorConfig.toLayer(() => Effect.never),
		W.DeleteEditorPage.toLayer(() => Effect.never),
		W.SetEditorCustomDomain.toLayer(() => Effect.never),
		W.CheckEditorCustomDomain.toLayer(() => Effect.never),
		W.RemoveEditorCustomDomain.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const editorFixtureLayer = (reads: EditorReads) =>
	Layer.mergeAll(
		fixtureData(reads),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The editor's props in `orgId` at UTC on a desktop viewport, at the case's address. */
export const editorFixtureProps = (orgId: string, c: EditorCase): EditorProps => ({
	pageId: c.rawPageId ?? EDITOR_PUBLIC_ID,
	search: { view: c.view, section: c.section },
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

/** The query results the page holds once `reads` answered. */
export const editorQueriesOf = (reads: EditorReads): EditorQueries => ({
	page: resultOf(reads.page),
	components: resultOf(reads.components),
	incidents: resultOf(reads.incidents),
	monitors: resultOf(reads.monitors),
	customDomain: resultOf(reads.customDomain),
	config: resultOf(reads.config),
	grants: AsyncResult.success(reads.grants),
})

/** A step of the case, run through the editor's own steps. */
const stepOf = (c: Ctx, step: EditorStep): EditorModel => {
	switch (step._tag) {
		case "OpenComponent":
			return C.leaveComponent(
				c,
				c.model.panel?._tag === "Component" && c.model.panel.componentId === step.id
					? { _tag: "Close" }
					: { _tag: "Open", componentId: step.id, isRevealed: false },
			).model
		case "ComponentField":
			return C.changeComponent(c, step.field, step.value).model
		case "MoveComponent":
			return C.nudgeComponent(c, step.id, step.offset).model
		case "AskDeleteComponent":
			return C.askDeleteComponent(c, step.id).model
		case "OpenAdd":
			return C.leaveComponent(c, { _tag: "Add" }).model
		case "OpenIncident":
			return I.selectIncident(c, step.id).model
		case "NewIncident":
			return I.openComposer(c, step.kind).model
		case "IncidentField":
			return I.changeIncident(c, step.field, step.value).model
		case "ToggleIncidentComponent":
			return I.toggleIncidentComponent(c, step.id).model
		case "ReviewIncident":
			return I.reviewIncident(c).model
		case "PostUpdate":
			return I.openUpdate(c, step.id, step.isResolving).model
		case "UpdateField":
			return I.changeUpdate(c, step.field, step.value).model
		case "ReviewUpdate":
			return I.reviewUpdate(c).model
		case "EditIncident":
			return I.openIncidentEdit(c, step.id).model
		case "IncidentEditField":
			return I.changeIncidentEdit(c, step.field, step.value).model
		case "AskDeleteIncident":
			return I.askDeleteIncident(c, step.id).model
		case "Setting":
			return S.changeSetting(c, step.field, step.value).model
		case "SaveSettingsFailed": {
			const saving = S.saveSettings(c).model
			return S.saveSettingsFailed({ ...c, model: saving }, step.failure).model
		}
		case "PickVisibility":
			return A.pickVisibility(c, step.visibility).model
		case "Password":
			return A.changePassword(c, step.value).model
		case "CustomDomain":
			return D.changeCustomDomain(c, step.value).model
		case "AskRemoveDomain":
			return { ...c.model, isRemoveDomainOpen: true }
		case "BreakGlass":
			return S.askBreakGlass(c, step.action).model
		case "TokenIssued":
			return { ...c.model, revealedToken: { token: step.token, suffix: step.suffix } }
		case "EditJson":
			return D.editJson(c).model
		case "Json":
			return D.changeJson(c, step.value).model
		case "AskDeletePage":
			return { ...c.model, isDeletePageOpen: true }
		case "EditBranding":
			return S.editBrandingImage(c, step.field).model
		case "PickPreset":
			return S.changeTheme(c, { preset: step.preset, ...STATUS_PAGE_PRESET_DEFAULTS[step.preset] })
				.model
		case "ThemeColor":
			return S.changeTheme(c, { [step.field]: step.value }).model
		case "Publish":
			return S.publish(c).model
		case "PreviewState":
			return { ...c.model, previewState: step.state }
		case "PreviewWidth":
			return { ...c.model, previewWidth: step.width }
	}
}

/** A state's Model, as its steps leave it over its reads. */
export const editorSeedOf = (orgId: string, c: EditorCase): EditorModel => {
	const props = editorFixtureProps(orgId, c)
	const queries = editorQueriesOf(editorReadsOf(c))
	const location = locationOf({ props })
	const entered: EditorModel = {
		...editorInitial(STATUS_PAGE_BASE_URL),
		nowMs: EDITOR_NOW,
		orgKey: c.noOrgKey === true ? null : EDITOR_ORG_KEY,
	}
	const ctx = (model: EditorModel): Ctx => ({ model, props, queries })
	const seen = readLocation(ctx(entered), location.tab, location.section).model
	return Arr.reduce(c.steps ?? [], seen, (model, step) => withSheet(ctx(stepOf(ctx(model), step))))
}

/** The page seeded as `seed`, with the real app requests, for the shell lab's island. */
export const editorIslandFixturePage = (reads: EditorReads, seed: EditorModel) =>
	seededEditorPage(seed).pipe(Component.provide([fixtureData(reads), ...appRequestsLayer]))
