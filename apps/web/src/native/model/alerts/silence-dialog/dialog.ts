import { V2AlertSilenceMatchers } from "@maple/domain/http/v2"
import { Schema } from "effect"
import * as Combobox from "@maple/views/ui/combobox.helpers"
import * as Dialog from "@maple/views/ui/dialog.helpers"

export const SilenceDuration = Schema.Literals(["1h", "4h", "morning", "custom"])

export type SilenceDuration = typeof SilenceDuration.Type

const Chips = Schema.Array(Schema.String)

/** What the silence covers: fixed by the page that opened it, or picked as chips (the hub's "New silence"). */
export const Scope = Schema.Union([
	Schema.TaggedStruct("Fixed", { label: Schema.String, matchers: V2AlertSilenceMatchers }),
	Schema.TaggedStruct("Typed", { services: Chips, tags: Chips, environments: Chips }),
])

export type Scope = typeof Scope.Type

/** One chips input per scope field; each field's chips live on the scope. */
const ScopeCombos = Schema.Struct({
	services: Combobox.Model,
	tags: Combobox.Model,
	environments: Combobox.Model,
})

export const Model = Schema.Struct({
	dialog: Dialog.Model,
	scope: Scope,
	combos: ScopeCombos,
	reason: Schema.String,
	duration: SilenceDuration,
	/** The custom end, as a `datetime-local` input holds it (`2026-11-06T18:30`), in `timeZone`. */
	until: Schema.String,
	timeZone: Schema.String,
	/** The wall clock when the dialog opened: a custom end is checked against it. */
	nowMs: Schema.Number,
	isSaving: Schema.Boolean,
	/** A save was tried on an incomplete form: each field left out says so. */
	isShowingErrors: Schema.Boolean,
	/** Bumped on every open: a save's result only settles the form it was sent from. */
	openCount: Schema.Number,
})

export type Model = typeof Model.Type
