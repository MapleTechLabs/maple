// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"

// `FileInput` (Effect UI): a hidden `<input type="file">` that a visible button opens by id, as
// `../ui/file-input`; it reports the picked files through `onChange`.

export type FileInputOptions<M> = Readonly<{
	id: string
	/** Accessible name, for when it is opened without its button. */
	label: string
	/** The `accept` filter (`.json`, `image/*`). */
	accept?: string | undefined
	onChange: (files: ReadonlyArray<File>) => M
	className?: string | undefined
}>

export const FileInput = <M>(h: Html.H<M>, options: FileInputOptions<M>) =>
	h.input
		.attrs({
			accept: options.accept,
			"aria-label": options.label,
			class: cn("hidden", options.className),
			type: "file",
			id: options.id,
			"data-slot": "file-input",
		})
		.on("change", ({ files }) => options.onChange(files))
