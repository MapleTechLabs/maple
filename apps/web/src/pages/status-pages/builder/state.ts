/** The new page builder's Model and what is read from it: the order, the checks, the payloads. */
import type {
	StatusPageDraftComponent,
	StatusPagePreviewParams,
	V2StatusPageCreateParams,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import { V2UptimeMonitor as V2UptimeMonitorSchema } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import {
	customDomainIssue,
	normalizeCustomDomain,
	STATUS_PAGE_PRESET_DEFAULTS,
	StatusPageThemeAppearance,
	StatusPageThemePreset,
} from "@maple/domain/status-page"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { groupedOrder } from "../model/shared/component-order"
import {
	type ComponentForm,
	ComponentForm as ComponentFormSchema,
	componentPayload,
	emptyComponentForm,
	orNull,
} from "../model/shared/form"
import { SLUG_TAKEN_MESSAGE, slugIssue } from "../model/shared/slug"
import { PreviewHistory, PreviewScheme } from "../preview-model"
import { emptyPicker, monitorKey, Picker, PRECHECK_MAX_MONITORS } from "../shared/picker"

/** Publish makes the page public at once; a draft stays private until published. */
export const SubmitMode = Schema.Literals(["publish", "draft"])
export type SubmitMode = typeof SubmitMode.Type

/** A component the page will have: its key (for the list and the drag) and its fields. */
export const DraftRow = Schema.Struct({ key: Schema.String, form: ComponentFormSchema })
export type DraftRow = typeof DraftRow.Type

export const BuilderModel = Schema.Struct({
	nowMs: Schema.NullOr(Schema.Number),
	/** The list is seeded from the first monitors read, then belongs to the user. */
	isSeeded: Schema.Boolean,
	/** Monitors created from the Add sheet, shown before the monitors read answers again. */
	createdMonitors: Schema.Array(V2UptimeMonitorSchema),
	name: Schema.String,
	slug: Schema.String,
	/** `statusPageOrgKey` of the org, none until computed: the address is `/s/<org key>/<slug>`. */
	orgKey: Schema.Option(Schema.String),
	/** An optional custom domain (`status.acme.com`), set right after the page is created. */
	customDomain: Schema.String,
	/** The user typed an address; until then it follows the name. */
	isSlugEdited: Schema.Boolean,
	isNameTouched: Schema.Boolean,
	/** The page's components, in the order they were added or moved. */
	rows: Schema.Array(DraftRow),
	/** The rows the page filled in itself; any difference from them is the user's edit. */
	seededRows: Schema.Array(DraftRow),
	nextKey: Schema.Number,
	/** The row opened in place, its fields under it. */
	openKey: Schema.NullOr(Schema.String),
	/** What is typed in the open row's Group search. */
	groupQuery: Schema.String,
	/** Add components: the monitors not on the page yet, a URL to monitor, a component by hand. */
	isAddOpen: Schema.Boolean,
	addPicker: Picker,
	/** Bumped each time the sheet opens; a monitor create answers only the sheet it came from. */
	addSession: Schema.Number,
	preset: StatusPageThemePreset,
	appearance: StatusPageThemeAppearance,
	previewScheme: PreviewScheme,
	/** Bumped on every edit; a debounce or a preview answer from an older one is stale. */
	previewGeneration: Schema.Number,
	/** The generation the shown history came from. */
	previewShown: Schema.Number,
	previewHistory: PreviewHistory,
	isPreviewLoading: Schema.Boolean,
	previewFailure: Schema.NullOr(LoadFailure),
	submitting: Schema.NullOr(SubmitMode),
	createFailure: Schema.NullOr(LoadFailure),
	/** An address the server refused as taken; it blocks publishing until changed. */
	takenSlug: Schema.NullOr(Schema.String),
})
export type BuilderModel = typeof BuilderModel.Type

export const BUILDER_INITIAL: BuilderModel = {
	nowMs: null,
	isSeeded: false,
	createdMonitors: [],
	name: "",
	slug: "",
	orgKey: Option.none(),
	customDomain: "",
	isSlugEdited: false,
	isNameTouched: false,
	rows: [],
	seededRows: [],
	nextKey: 1,
	openKey: null,
	groupQuery: "",
	isAddOpen: false,
	addPicker: emptyPicker,
	addSession: 0,
	preset: "default",
	appearance: "auto",
	previewScheme: "light",
	previewGeneration: 0,
	previewShown: 0,
	previewHistory: [],
	isPreviewLoading: false,
	previewFailure: null,
	submitting: null,
	createFailure: null,
	takenSlug: null,
}

export const PICKER_ID = "status-page-builder"
export const ADD_PICKER_ID = "status-page-builder-add"
export const ADD_SHEET_ID = "status-page-builder-add"
export const GROUP_PICKER_ID = "status-page-builder-group"
export const FIELDS_ID = "status-page-builder-component"
export const NAME_ID = "status-page-builder-name"
export const SLUG_ID = "status-page-builder-slug"
export const DOMAIN_ID = "status-page-builder-domain-input"

/** The viewer may change what this page edits (`status_pages:edit`). */
export const canManage = (grants: ReadonlyArray<Policy.Permission>): boolean =>
	Policy.can(grants, "status_pages:edit")

/** The monitors read's answer and those created since, each once. */
export const knownMonitors = (
	read: ReadonlyArray<V2UptimeMonitor>,
	model: Pick<BuilderModel, "createdMonitors">,
): ReadonlyArray<V2UptimeMonitor> =>
	Arr.dedupeWith([...read, ...model.createdMonitors], (a, b) => a.id === b.id)

const hasCustomDomain = (model: BuilderModel): boolean => Str.trim(model.customDomain) !== ""

/** Why the typed custom domain cannot be set; nothing while the field is empty (it is optional). */
export const customDomainError = (model: BuilderModel): string | null =>
	hasCustomDomain(model) ? customDomainIssue(normalizeCustomDomain(model.customDomain)) : null

export const customDomainToSet = (model: BuilderModel): Option.Option<string> =>
	hasCustomDomain(model) ? Option.some(normalizeCustomDomain(model.customDomain)) : Option.none()

export const nameIssue = (model: BuilderModel): string | null =>
	model.isNameTouched && Str.trim(model.name) === "" ? "Add a name." : null

/** The address's problem: the server's "taken", or what the API would refuse. */
export const slugError = (model: BuilderModel): string | null =>
	model.takenSlug !== null && model.takenSlug === model.slug
		? SLUG_TAKEN_MESSAGE
		: model.slug === "" && !model.isNameTouched
			? null
			: slugIssue(model.slug)

const safeKey = (key: string) => Str.replace(":", "-")(key)

/** A row's head in the list: the button that opens and closes it. */
export const rowIdOf = (key: string): string => `${PICKER_ID}-row-${safeKey(key)}`

/** A row's drag grip in the list. */
export const gripIdOf = (key: string): string => `${PICKER_ID}-grip-${safeKey(key)}`

/** A group's drag grip in the list. */
export const groupGripIdOf = (group: string | null): string =>
	`${PICKER_ID}-group-grip-${group === null ? "none" : encodeURIComponent(group)}`

/** The rows as the order helpers take them: the key as the id, a blank group as none. */
export const placed = (rows: ReadonlyArray<DraftRow>) =>
	Arr.map(rows, (row) => ({ id: row.key, group: orNull(row.form.group), row }))

/** The rows as the page lists them: each group where its first member is, members in order. */
export const orderedRows = (model: Pick<BuilderModel, "rows">): ReadonlyArray<DraftRow> =>
	Arr.map(groupedOrder(placed(model.rows)), (item) => item.row)

const isNamed = (row: DraftRow) => Str.trim(row.form.name) !== ""

/** Every check a create must pass, so neither button sends a page the API would refuse. */
export const canSubmit = (model: BuilderModel, grants: ReadonlyArray<Policy.Permission>): boolean =>
	canManage(grants) &&
	model.submitting === null &&
	!model.addPicker.isCreatingMonitor &&
	Str.trim(model.name) !== "" &&
	slugIssue(model.slug) === null &&
	model.takenSlug !== model.slug &&
	Arr.every(model.rows, isNamed) &&
	customDomainError(model) === null

/** What a create still waits for that no field says yet, or null. */
export const missingName = (model: BuilderModel): string | null =>
	Str.trim(model.name) === ""
		? "Name the page to publish or save it."
		: Arr.every(model.rows, isNamed)
			? null
			: "Name every component to publish or save the page."

/** The preset carries its own font and corners; the builder offers no other choice of either. */
const themeOf = (model: BuilderModel) => ({
	preset: model.preset,
	appearance: model.appearance,
	...STATUS_PAGE_PRESET_DEFAULTS[model.preset],
})

/** The page's components in page order; rows not named yet are left out, which the API refuses. */
const componentsOf = (model: BuilderModel): ReadonlyArray<StatusPageDraftComponent> =>
	Arr.map(Arr.filter(orderedRows(model), isNamed), (row) => componentPayload(row.form))

export const previewDraft = (model: BuilderModel): StatusPagePreviewParams => ({
	name: Str.trim(model.name),
	slug: model.slug,
	theme: themeOf(model),
	components: componentsOf(model),
})

export const createPayload = (model: BuilderModel, mode: SubmitMode): V2StatusPageCreateParams => ({
	name: Str.trim(model.name),
	slug: model.slug,
	theme: themeOf(model),
	components: componentsOf(model),
	publish: mode === "publish",
})

const monitorForm = (monitor: V2UptimeMonitor): ComponentForm => ({
	...emptyComponentForm,
	name: monitor.name,
	monitorId: monitor.id,
})

/** A small org's page starts with every monitor on it but heartbeats; past that, the user adds them. */
export const seedRows = (monitors: ReadonlyArray<V2UptimeMonitor>): ReadonlyArray<DraftRow> =>
	monitors.length > PRECHECK_MAX_MONITORS
		? []
		: Arr.flatMap(monitors, (monitor) =>
				monitor.kind === "heartbeat"
					? []
					: [{ key: monitorKey(monitor.id), form: monitorForm(monitor) }],
			)

export const formOfDraft = (component: StatusPageDraftComponent): ComponentForm => ({
	...emptyComponentForm,
	name: component.name,
	group: component.group ?? "",
	monitorId: component.monitor_id ?? "",
	manualStatus: component.manual_status ?? "",
	showUptime: component.show_uptime ?? true,
})
