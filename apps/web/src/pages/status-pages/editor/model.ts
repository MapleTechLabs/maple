/**
 * The status page editor's Model: what the user did and what is in flight. The page, its
 * components, incidents, monitors, custom domain and config are queries, never copied here.
 */
import { StatusPageComponentId, StatusPageIncidentId, StatusPageVisibility } from "@maple/domain"
import {
	StatusPageConfig,
	V2StatusPage,
	V2StatusPageComponent,
	V2StatusPageCustomDomain,
	V2StatusPageIncident,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import {
	BrandingField,
	ComponentForm,
	emptyComponentForm,
	emptyIncidentForm,
	IncidentEditForm,
	IncidentForm,
	SettingsForm,
	UpdateForm,
} from "../model/shared/form"
import { PreviewHistory, PreviewScheme, PreviewState, PreviewWidth } from "../preview-model"
import { emptyPicker, Picker } from "../shared/picker"

/** Where the Post incident dialog is: writing it, or reviewing what publishing it changes. */
export const ComposeStep = Schema.Literals(["write", "review"])
export type ComposeStep = typeof ComposeStep.Type

/** The dialogs that hold an incident's words; Edit details can open over Post update. */
export const IncidentDialog = Schema.Literals(["compose", "update", "edit"])
export type IncidentDialog = typeof IncidentDialog.Type

/**
 * The Post update dialog's form: being written, under review, posting, or showing why the post
 * failed. `Closed` until the dialog first opens; a closed dialog keeps its last form while it fades.
 */
export const UpdateFormState = Schema.Union([
	Schema.TaggedStruct("Closed", {}),
	Schema.TaggedStruct("Writing", { form: UpdateForm }),
	Schema.TaggedStruct("Reviewing", { form: UpdateForm }),
	Schema.TaggedStruct("Posting", { form: UpdateForm }),
	Schema.TaggedStruct("Failed", { form: UpdateForm, failure: LoadFailure }),
])
export type UpdateFormState = typeof UpdateFormState.Type

export const JsonEdit = Schema.Struct({
	draft: Schema.String,
	/** The saved document the draft was opened from: its diff base and the version an apply sends. */
	base: StatusPageConfig,
	/** After a conflict: the next good config read becomes the base, keeping the typed draft. */
	isRebasing: Schema.Boolean,
})
export type JsonEdit = typeof JsonEdit.Type

export const BreakGlassAction = Schema.Literals(["rotate", "revoke"])
export type BreakGlassAction = typeof BreakGlassAction.Type

/** The part of the Access save in flight: the new password, the visibility, or a leftover password's removal. */
export const AccessAction = Schema.Literals(["visibility", "password", "removePassword"])
export type AccessAction = typeof AccessAction.Type

/** A freshly issued break-glass token: shown once, never read back. */
export const RevealedToken = Schema.Struct({ token: Schema.String, suffix: Schema.String })

/** What is open: one component (in its Monitors row), or an incident or Add monitors (in the sheet). */
export const Panel = Schema.Union([
	Schema.TaggedStruct("Component", { componentId: StatusPageComponentId }),
	Schema.TaggedStruct("Incident", { incidentId: StatusPageIncidentId }),
	/** `session` tells this opening of Add from earlier ones whose writes are still in flight. */
	Schema.TaggedStruct("Add", { session: Schema.Number }),
])
export type Panel = typeof Panel.Type

/** The last component save, for the component it belongs to: in flight, landed, or refused with why. */
export const ComponentSave = Schema.Union([
	Schema.TaggedStruct("Saving", { componentId: StatusPageComponentId, form: ComponentForm }),
	Schema.TaggedStruct("Saved", { componentId: StatusPageComponentId }),
	Schema.TaggedStruct("Failed", { componentId: StatusPageComponentId, failure: LoadFailure }),
])
export type ComponentSave = typeof ComponentSave.Type

/** What leaving a component with unsaved edits does once they are discarded. */
export const ComponentLeave = Schema.Union([
	Schema.TaggedStruct("Open", { componentId: StatusPageComponentId, isRevealed: Schema.Boolean }),
	Schema.TaggedStruct("Close", {}),
	Schema.TaggedStruct("Add", {}),
])
export type ComponentLeave = typeof ComponentLeave.Type

/** A leave waiting on the discard confirm, and the component whose edits it drops. */
export const PendingLeave = Schema.Struct({ componentId: StatusPageComponentId, action: ComponentLeave })

/** The tab and section last seen, so a search change can tell what it left. */
export const SeenLocation = Schema.Struct({ tab: Schema.String, section: Schema.String })
export type SeenLocation = typeof SeenLocation.Type

export const CustomDomainAction = Schema.Literals(["set", "check", "remove"])

export const EditorModel = Schema.Struct({
	seenLocation: Schema.NullOr(SeenLocation),
	/**
	 * What a write answered, shown over the reads until they are fetched again: the saved page,
	 * the components as saved or reordered, the custom domain as set. A fresh read clears each.
	 */
	savedPage: Schema.NullOr(V2StatusPage),
	savedComponents: Schema.NullOr(Schema.Array(V2StatusPageComponent)),
	savedDomain: Schema.NullOr(V2StatusPageCustomDomain),
	/** An incident just created, listed until the incidents are read again. */
	createdIncident: Schema.NullOr(V2StatusPageIncident),
	nowMs: Schema.NullOr(Schema.Number),
	/** `statusPageOrgKey` of the org, null until computed: the address is `/s/<org key>/<slug>`. */
	orgKey: Schema.NullOr(Schema.String),
	/** The status Worker's origin; empty hides the public links (no status domain yet). */
	publicBaseUrl: Schema.String,
	panel: Schema.NullOr(Panel),
	/** A component opened from the page preview, whose row scrolls into view as it opens. */
	revealComponentId: Schema.NullOr(StatusPageComponentId),
	/** The field a header or footer click in the preview asked for, revealed once its section opens. */
	revealFieldId: Schema.NullOr(Schema.String),
	/** What the sheet shows: the last incident or Add `panel` held, kept while the sheet closes. */
	sheetPanel: Schema.NullOr(Panel),
	/** The incident the sheet last showed, so a closing sheet keeps it after a delete. */
	sheetIncident: Schema.NullOr(V2StatusPageIncident),
	// Preview
	previewScheme: PreviewScheme,
	previewWidth: PreviewWidth,
	previewState: PreviewState,
	previewGeneration: Schema.Number,
	previewShown: Schema.Number,
	previewHistory: PreviewHistory,
	// Components
	componentForm: ComponentForm,
	componentSave: Schema.NullOr(ComponentSave),
	/** What is typed in the open component's Group search. */
	groupQuery: Schema.String,
	pendingLeave: Schema.NullOr(PendingLeave),
	isDiscardOpen: Schema.Boolean,
	confirmDeleteComponentId: Schema.NullOr(StatusPageComponentId),
	isDeleteComponentOpen: Schema.Boolean,
	isDeletingComponent: Schema.Boolean,
	/** Every component's id in the order a drag or arrow key left them, waiting on Save. */
	pendingOrder: Schema.NullOr(Schema.Array(StatusPageComponentId)),
	isSavingOrder: Schema.Boolean,
	orderFailure: Schema.NullOr(LoadFailure),
	addPicker: Picker,
	isAddingComponents: Schema.Boolean,
	addSession: Schema.Number,
	/** Monitors created from Add, shown before the monitors read answers again. */
	createdMonitors: Schema.Array(V2UptimeMonitor),
	// Incidents
	isComposeOpen: Schema.Boolean,
	composeStep: ComposeStep,
	incidentForm: IncidentForm,
	isCreatingIncident: Schema.Boolean,
	incidentFailure: Schema.NullOr(LoadFailure),
	isUpdateOpen: Schema.Boolean,
	updateForm: UpdateFormState,
	publishingIncidentIds: Schema.Array(StatusPageIncidentId),
	isEditIncidentOpen: Schema.Boolean,
	incidentEdit: Schema.NullOr(IncidentEditForm),
	isSavingIncident: Schema.Boolean,
	incidentEditFailure: Schema.NullOr(LoadFailure),
	/** Closing a dialog that holds unsent words asks first. */
	discardingIncident: Schema.NullOr(IncidentDialog),
	/** The update as its dialog opened, a prefilled message included: only edits past it are asked about. */
	openedUpdate: Schema.NullOr(UpdateForm),
	confirmDeleteIncidentId: Schema.NullOr(StatusPageIncidentId),
	isDeleteIncidentOpen: Schema.Boolean,
	isDeletingIncident: Schema.Boolean,
	// Settings
	settingsEdits: Schema.NullOr(SettingsForm),
	brandingDrag: Schema.NullOr(BrandingField),
	isBrandingOpen: Schema.Boolean,
	brandingDialogField: BrandingField,
	brandingLink: Schema.String,
	/** Bumped by each upload, link, removal and discard: a file read that finishes later is dropped. */
	brandingRead: Schema.Number,
	isSavingSettings: Schema.Boolean,
	/** The form the last settings save sent: edits typed since are not in it. */
	sentSettings: Schema.NullOr(SettingsForm),
	/** Basic settings' Save: Who can view saves once the fields have. */
	savesAccessNext: Schema.Boolean,
	settingsFailure: Schema.NullOr(LoadFailure),
	/** The address the last save was refused for, another page having it. */
	takenSlug: Schema.NullOr(Schema.String),
	isPublishing: Schema.Boolean,
	isBreakGlassOpen: Schema.Boolean,
	breakGlassAction: Schema.NullOr(BreakGlassAction),
	isChangingBreakGlass: Schema.Boolean,
	revealedToken: Schema.NullOr(RevealedToken),
	isDeletePageOpen: Schema.Boolean,
	isDeletingPage: Schema.Boolean,
	// Access
	accessAction: Schema.NullOr(AccessAction),
	/** Who can view as picked; null while it is the page's. */
	visibilityDraft: Schema.NullOr(StatusPageVisibility),
	passwordDraft: Schema.String,
	accessFailure: Schema.NullOr(LoadFailure),
	// Custom domain
	/** The hostname as typed; null while the field shows the saved one. */
	customDomainDraft: Schema.NullOr(Schema.String),
	customDomainAction: Schema.NullOr(CustomDomainAction),
	customDomainFailure: Schema.NullOr(LoadFailure),
	isRemoveDomainOpen: Schema.Boolean,
	// JSON
	jsonEdit: Schema.NullOr(JsonEdit),
	isApplyingJson: Schema.Boolean,
	jsonFailure: Schema.NullOr(LoadFailure),
})
export type EditorModel = typeof EditorModel.Type

export const editorInitial = (publicBaseUrl: string): EditorModel => ({
	seenLocation: null,
	savedPage: null,
	savedComponents: null,
	savedDomain: null,
	createdIncident: null,
	nowMs: null,
	orgKey: null,
	publicBaseUrl,
	panel: null,
	revealComponentId: null,
	revealFieldId: null,
	sheetPanel: null,
	sheetIncident: null,
	previewScheme: "light",
	previewWidth: "desktop",
	previewState: "live",
	previewGeneration: 0,
	previewShown: 0,
	previewHistory: [],
	componentForm: emptyComponentForm,
	componentSave: null,
	groupQuery: "",
	pendingLeave: null,
	isDiscardOpen: false,
	confirmDeleteComponentId: null,
	isDeleteComponentOpen: false,
	isDeletingComponent: false,
	pendingOrder: null,
	isSavingOrder: false,
	orderFailure: null,
	addPicker: emptyPicker,
	isAddingComponents: false,
	addSession: 0,
	createdMonitors: [],
	isComposeOpen: false,
	composeStep: "write",
	incidentForm: emptyIncidentForm("incident"),
	isCreatingIncident: false,
	incidentFailure: null,
	isUpdateOpen: false,
	updateForm: { _tag: "Closed" },
	publishingIncidentIds: [],
	isEditIncidentOpen: false,
	incidentEdit: null,
	isSavingIncident: false,
	incidentEditFailure: null,
	discardingIncident: null,
	openedUpdate: null,
	confirmDeleteIncidentId: null,
	isDeleteIncidentOpen: false,
	isDeletingIncident: false,
	settingsEdits: null,
	brandingDrag: null,
	isBrandingOpen: false,
	brandingDialogField: "logoUrl",
	brandingLink: "",
	brandingRead: 0,
	isSavingSettings: false,
	sentSettings: null,
	savesAccessNext: false,
	settingsFailure: null,
	takenSlug: null,
	isPublishing: false,
	isBreakGlassOpen: false,
	breakGlassAction: null,
	isChangingBreakGlass: false,
	revealedToken: null,
	isDeletePageOpen: false,
	isDeletingPage: false,
	accessAction: null,
	visibilityDraft: null,
	passwordDraft: "",
	accessFailure: null,
	customDomainDraft: null,
	customDomainAction: null,
	customDomainFailure: null,
	isRemoveDomainOpen: false,
	jsonEdit: null,
	isApplyingJson: false,
	jsonFailure: null,
})
