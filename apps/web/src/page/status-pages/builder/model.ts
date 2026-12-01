import * as Policy from "@maple/domain/policy"
import { V2UptimeMonitor } from "@maple/domain/http/v2"
import { StatusPageThemeAppearance, StatusPageThemePreset } from "@maple/domain/status-page"
import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Combobox from "@maple/views/ui/combobox"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Dialog from "@maple/views/ui/dialog"
import { StatusPageSetupMethod } from "../../../route/search"
import { ComponentForm } from "../shared/form"
import { Picker } from "../shared/picker"
import { PreviewHistory, PreviewScheme } from "../shared/preview"

// `/status-pages/new`: first the choice between a coding agent (over the MCP) and the builder. The
// builder: a page's name, address, components and look on one screen, beside the
// page as visitors will get it.

/** Publish makes the page public at once; a draft stays private until published. */
export const SubmitMode = Schema.Literals(["publish", "draft"])
export type SubmitMode = typeof SubmitMode.Type

/** A component the page will have: its key (for the list and the drag) and its fields. */
export const DraftRow = Schema.Struct({ key: Schema.String, form: ComponentForm })
export type DraftRow = typeof DraftRow.Type

export const Model = Schema.Struct({
	/** How the page is set up; `null` until the user picks (`?setup=`). */
	setup: Schema.NullOr(StatusPageSetupMethod),
	/** The agent setup's copy buttons: its prompt, and the Claude Code `mcp add` command. */
	promptCopy: CopyButton.Model,
	mcpCommandCopy: CopyButton.Model,
	nowMs: Schema.NullOr(Schema.Number),
	grants: Schema.Array(Policy.PermissionName),
	isSessionLoaded: Schema.Boolean,
	monitors: KeyedSchema(Schema.Array(V2UptimeMonitor), LoadFailure),
	/** The list is seeded from the first monitors read, then belongs to the user. */
	isSeeded: Schema.Boolean,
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
	nextKey: Schema.Number,
	/** The row opened in place, its fields under it. */
	openKey: Schema.NullOr(Schema.String),
	groupPicker: Combobox.Model,
	/** Add components: the monitors not on the page yet, a URL to monitor, a component by hand. */
	addSheet: Dialog.Model,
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
export type Model = typeof Model.Type

/** The viewer may change what this page edits (`status_pages:edit`). */
export const canManage = (model: Pick<Model, "grants">): boolean =>
	Policy.can(model.grants, "status_pages:edit")
