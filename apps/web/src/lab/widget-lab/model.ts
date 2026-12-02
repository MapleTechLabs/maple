import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as Shell from "../../shell"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Toast from "@maple/views/ui/toast"

// `/lab/widgets`: every dashboard tile over fixtures. The tiles are Effect UI (`LabTiles`); this
// Foldkit frame keeps the shell, the section anchors and the copy-button scenarios.

export const Model = Schema.Struct({
	shell: Shell.Model,
	toasts: Toast.Model,
	copies: Schema.Record(Schema.String, CopyButton.Model),
	/** The session org: the dashboards collection syncs for it. */
	orgId: Schema.NullOr(Schema.String),
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotShellMessage: { message: Shell.Message },
	GotToastMessage: { message: Toast.Message },
	GotCopyMessage: { slot: Schema.String, message: CopyButton.Message },
	UpdatedDashboards: { orgId: Schema.String },
})
export type Message = typeof Message.Type
