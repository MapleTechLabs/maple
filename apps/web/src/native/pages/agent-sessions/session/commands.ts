// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The session page's clipboard and download Commands: payload copies, code blocks and the span panel's copies. */
import { Command } from "@effect/ui"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { afterCopyStatusHold } from "@maple/views/ui/copy-button.helpers"
import { Effect, Schema } from "effect"
import { saveFile } from "../../../../page/kit/save-file"
import { SessionMessage as Msg } from "./messages"

export const CopySessionPayload = Command.make(
	"agent-session/CopyPayload",
	{ args: { key: Schema.String, text: Schema.String, generation: Schema.Number } },
	({ key, text, generation }) =>
		Effect.map(writeClipboard(text), (isCopied) =>
			Msg.CompletedPayloadCopy({ key, generation, isCopied }),
		),
)

/** A payload's check (or cross) holds 2s, then the copy glyph shows again. */
export const WaitPayloadCopyHold = Command.make(
	"agent-session/WaitPayloadCopyHold",
	{ args: { key: Schema.String, generation: Schema.Number } },
	({ key, generation }) => afterCopyStatusHold(Msg.ElapsedPayloadCopy({ key, generation })),
)

const DOWNLOAD_EXTENSIONS = new Map([
	["ts", "ts"],
	["typescript", "ts"],
	["js", "js"],
	["json", "json"],
	["py", "py"],
])

/** A code block's Copy (the clipboard) or Download (`file.<ext>`). */
export const RunSessionCodeAction = Command.make(
	"agent-session/CodeAction",
	{
		args: { action: Schema.Literals(["copy", "download"]), code: Schema.String, language: Schema.String },
	},
	({ action, code, language }) =>
		(action === "copy"
			? writeClipboard(code)
			: Effect.as(
					saveFile(`file.${DOWNLOAD_EXTENSIONS.get(language) ?? "txt"}`, code, "text/plain"),
					false,
				)
		).pipe(Effect.map((isCopied) => Msg.CompletedCodeAction({ code, isCopied }))),
)

/** A code block's Copy holds its check for 2s, then shows Copy again. */
export const WaitCodeCopied = Command.make(
	"agent-session/WaitCodeCopied",
	{ args: { generation: Schema.Number } },
	({ generation }) => afterCopyStatusHold(Msg.ElapsedCodeCopied({ generation })),
)

export const CopyPanelValue = Command.make(
	"agent-session/CopyPanelValue",
	{ args: { id: Schema.String, text: Schema.String, generation: Schema.Number } },
	({ id, text, generation }) =>
		Effect.map(writeClipboard(text), (isCopied) => Msg.CompletedPanelCopy({ id, generation, isCopied })),
)

export const WaitPanelCopyHold = Command.make(
	"agent-session/WaitPanelCopyHold",
	{ args: { id: Schema.String, generation: Schema.Number } },
	({ id, generation }) => afterCopyStatusHold(Msg.ElapsedPanelCopy({ id, generation })),
)
