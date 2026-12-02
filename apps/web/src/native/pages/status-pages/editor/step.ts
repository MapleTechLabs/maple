// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A pure step of the editor: the next Model and the Commands it runs. Steps chain like the Foldkit
 * editor's update helpers did; a handler applies the last one to `$`.
 */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { Navigate, ShowToast } from "../../../app-requests"
import type {
	ComputeEditorOrgKey,
	FetchEditorPreview,
	OpenPublicPage,
	ReadBrandingImage,
	ReadEditorClock,
	RefreshEditorReads,
	RetryEditorReads,
	TrackEditorMonitorCreated,
	WaitEditorPreview,
} from "./commands-local"
import type {
	AddEditorComponents,
	ApplyEditorConfig,
	CheckEditorCustomDomain,
	CreateEditorIncident,
	CreateEditorMonitor,
	DeleteEditorComponent,
	DeleteEditorIncident,
	DeleteEditorPage,
	PostEditorIncidentUpdate,
	PublishEditorIncident,
	PublishEditorPage,
	RemoveEditorCustomDomain,
	RemoveEditorPassword,
	ReorderEditorComponents,
	RevokeEditorToken,
	RotateEditorToken,
	SaveEditorComponent,
	SaveEditorIncident,
	SaveEditorSettings,
	SaveEditorVisibility,
	SetEditorCustomDomain,
	SetEditorPassword,
} from "./commands-writes"
import type { EditorStep } from "./def"
import type { EditorModel } from "./model"
import type { Ctx } from "./reads"
import { withSheet } from "./sheet"

/**
 * Every Command the editor runs. The silent local ones (focus, reveal, file pick) share
 * `OpenPublicPage`'s type, so it stands for them.
 */
export type EditorCommand =
	| ReturnType<(typeof ShowToast)["make"]>
	| ReturnType<(typeof Navigate)["make"]>
	| ReturnType<(typeof ReadEditorClock)["make"]>
	| ReturnType<(typeof ComputeEditorOrgKey)["make"]>
	| ReturnType<(typeof WaitEditorPreview)["make"]>
	| ReturnType<(typeof OpenPublicPage)["make"]>
	| ReturnType<(typeof ReadBrandingImage)["make"]>
	| ReturnType<(typeof FetchEditorPreview)["make"]>
	| ReturnType<(typeof RetryEditorReads)["make"]>
	| ReturnType<(typeof RefreshEditorReads)["make"]>
	| ReturnType<(typeof TrackEditorMonitorCreated)["make"]>
	| ReturnType<(typeof SaveEditorComponent)["make"]>
	| ReturnType<(typeof ReorderEditorComponents)["make"]>
	| ReturnType<(typeof DeleteEditorComponent)["make"]>
	| ReturnType<(typeof CreateEditorMonitor)["make"]>
	| ReturnType<(typeof AddEditorComponents)["make"]>
	| ReturnType<(typeof CreateEditorIncident)["make"]>
	| ReturnType<(typeof PostEditorIncidentUpdate)["make"]>
	| ReturnType<(typeof PublishEditorIncident)["make"]>
	| ReturnType<(typeof SaveEditorIncident)["make"]>
	| ReturnType<(typeof DeleteEditorIncident)["make"]>
	| ReturnType<(typeof SaveEditorSettings)["make"]>
	| ReturnType<(typeof PublishEditorPage)["make"]>
	| ReturnType<(typeof RotateEditorToken)["make"]>
	| ReturnType<(typeof RevokeEditorToken)["make"]>
	| ReturnType<(typeof SetEditorPassword)["make"]>
	| ReturnType<(typeof SaveEditorVisibility)["make"]>
	| ReturnType<(typeof RemoveEditorPassword)["make"]>
	| ReturnType<(typeof ApplyEditorConfig)["make"]>
	| ReturnType<(typeof DeleteEditorPage)["make"]>
	| ReturnType<(typeof SetEditorCustomDomain)["make"]>
	| ReturnType<(typeof CheckEditorCustomDomain)["make"]>
	| ReturnType<(typeof RemoveEditorCustomDomain)["make"]>

export type Out = Readonly<{ model: EditorModel; run: ReadonlyArray<EditorCommand> }>

export const out = (model: EditorModel, ...run: ReadonlyArray<EditorCommand>): Out => ({ model, run })

/** A step of the Model in `c`. */
export type Stepper = (c: Ctx) => Out

/** Joins steps left to right: each one's Model feeds the next, Commands add up. */
export const chain = (c: Ctx, ...steps: ReadonlyArray<Stepper>): Out =>
	Arr.reduce(steps, out(c.model), (previous, step) => {
		const next = step({ ...c, model: previous.model })
		return { model: next.model, run: [...previous.run, ...next.run] }
	})

/** Commands added after the step. */
export const andRun = (step: Out, ...run: ReadonlyArray<EditorCommand>): Out => ({
	model: step.model,
	run: [...step.run, ...run],
})

/** The handler's `$` as a step's context. */
export const ctxOf = ($: EditorStep): Ctx => ({ model: $.model, props: $.props, queries: $.queries })

/** The step written to `$`, the side sheet following what is open. */
export const apply = ($: EditorStep, step: Out) =>
	$.set(withSheet({ ...ctxOf($), model: step.model })).run(...step.run)

/** A step of `$`'s own context, written back to it. */
export const stepWith = ($: EditorStep, step: (c: Ctx) => Out) => apply($, step(ctxOf($)))

export const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

export const errorToast = (title: string, failure: LoadFailure) => toast("error", title, failure.message)

export const navigate = (url: string) => Navigate.make({ url, isReplace: false })
