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
	FocusEditorElement,
	OpenPublicPage,
	PickBrandingImage,
	ReadBrandingImage,
	ReadEditorClock,
	RefreshEditorReads,
	RetryEditorReads,
	RevealEditorField,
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

type Made<C extends { readonly make: (...args: never) => unknown }> = ReturnType<C["make"]>

/** Every Command the editor runs. */
export type EditorCommand =
	| Made<typeof ShowToast>
	| Made<typeof Navigate>
	| Made<typeof ReadEditorClock>
	| Made<typeof ComputeEditorOrgKey>
	| Made<typeof WaitEditorPreview>
	| Made<typeof OpenPublicPage>
	| Made<typeof FocusEditorElement>
	| Made<typeof RevealEditorField>
	| Made<typeof PickBrandingImage>
	| Made<typeof ReadBrandingImage>
	| Made<typeof FetchEditorPreview>
	| Made<typeof RetryEditorReads>
	| Made<typeof RefreshEditorReads>
	| Made<typeof TrackEditorMonitorCreated>
	| Made<typeof SaveEditorComponent>
	| Made<typeof ReorderEditorComponents>
	| Made<typeof DeleteEditorComponent>
	| Made<typeof CreateEditorMonitor>
	| Made<typeof AddEditorComponents>
	| Made<typeof CreateEditorIncident>
	| Made<typeof PostEditorIncidentUpdate>
	| Made<typeof PublishEditorIncident>
	| Made<typeof SaveEditorIncident>
	| Made<typeof DeleteEditorIncident>
	| Made<typeof SaveEditorSettings>
	| Made<typeof PublishEditorPage>
	| Made<typeof RotateEditorToken>
	| Made<typeof RevokeEditorToken>
	| Made<typeof SetEditorPassword>
	| Made<typeof SaveEditorVisibility>
	| Made<typeof RemoveEditorPassword>
	| Made<typeof ApplyEditorConfig>
	| Made<typeof DeleteEditorPage>
	| Made<typeof SetEditorCustomDomain>
	| Made<typeof CheckEditorCustomDomain>
	| Made<typeof RemoveEditorCustomDomain>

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
