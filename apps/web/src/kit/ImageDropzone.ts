// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { FileInput } from "@maple/views/kit/FileInput"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Effect, Option, String as Str } from "effect"

// `ImageDropzone` (Effect UI), as `page/kit/image-dropzone`: an image picker with a drop target and
// a preview. The parent owns `isDragging` and checks the picked file (`checkImageFile`).

const MAX_BYTES = Num.multiply(Num.multiply(10, 1024), 1024)
const ACCEPT = "image/png,image/jpeg,image/webp,image/gif"
const DEFAULT_HINT = "Drop an image or click to upload. PNG, JPG, WEBP or GIF, up to 10 MB."

/** The toast a rejected file gets, or none when it is an image within the size cap. */
export const checkImageFile = (file: File): Option.Option<string> =>
	!Str.startsWith("image/")(file.type)
		? Option.some("Please choose an image file")
		: file.size > MAX_BYTES
			? Option.some(
					`Image must be ${Num.round(Num.divideUnsafe(MAX_BYTES, Num.multiply(1024, 1024)), 0)} MB or smaller`,
				)
			: Option.none()

/** Opens the hidden input's picker (the browser allows it during the click that asked). */
export const clickFileInput = (inputId: string) =>
	Effect.sync(() => {
		document.getElementById(inputId)?.click()
	})

export type ImageDropzoneOptions<M> = Readonly<{
	inputId: string
	preview: View.Content<M>
	isUploading: boolean
	isDragging: boolean
	isReadOnly?: boolean | undefined
	targetLabel: string
	changeLabel: string
	/** `null` hides the hint; `undefined` shows the default one. */
	hint?: string | null | undefined
	/** Row layout: the title and hint beside the target, the actions on the right. */
	title?: string | undefined
	onPick: M
	onFiles: (files: ReadonlyArray<File>) => M
	onDragOver: M
	onDragLeave: M
	onRemove?: M | undefined
}>

const Target = <M>(h: Html.H<M>, options: ImageDropzoneOptions<M>, isInteractive: boolean) => {
	const isReadOnly = options.isReadOnly ?? false
	const target = h.div
		.attrs({
			"aria-disabled": isReadOnly ? undefined : isInteractive ? "false" : "true",
			"aria-label": isReadOnly ? undefined : options.targetLabel,
			role: isReadOnly ? undefined : "button",
			class: cn(
				"relative flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-md border border-dashed p-1 outline-none",
				isReadOnly
					? null
					: isInteractive
						? "cursor-pointer hover:border-primary-a4 active:border-primary-a4 focus-visible:ring-2 focus-visible:ring-ring"
						: "cursor-not-allowed opacity-60",
				options.isDragging ? "border-primary ring-2 ring-primary" : "border-transparent",
			),
			tabindex: isInteractive ? "0" : "-1",
		})
		.children(
			options.preview,
			options.isDragging &&
				HStack(h, {
					align: "center",
					justify: "center",
					className:
						"absolute inset-0 rounded-md bg-primary-a2 text-center text-3xs font-medium text-primary",
				}).children("Drop image"),
		)
	return isInteractive
		? target
				.on("click", options.onPick)
				.on("keydown", ({ key }) => (key === "Enter" || key === " " ? options.onPick : undefined), {
					preventDefault: true,
				})
				.dropTarget({ accepts: ["Files"], dropEffect: "copy" })
				.on("dragover", () => options.onDragOver)
				.on("dragleave", () => options.onDragLeave)
				.on("drop", ({ files }) => options.onFiles(files))
		: target
}

export const ImageDropzone = <M>(h: Html.H<M>, options: ImageDropzoneOptions<M>) => {
	const isReadOnly = options.isReadOnly ?? false
	const isInteractive = !options.isUploading && !isReadOnly
	const hint = options.hint === undefined ? DEFAULT_HINT : options.hint
	const actions =
		!isReadOnly &&
		HStack(h, { gap: "2", className: "shrink-0" }).children(
			Button(h, { variant: "outline", size: "sm", isLoading: options.isUploading }, [
				Icon(h, "UploadIcon", { className: "mr-1.5" }),
				options.changeLabel,
			]).on("click", options.onPick),
			options.onRemove !== undefined &&
				Button(h, { variant: "ghost", size: "sm", isDisabled: !isInteractive }, ["Remove"]).on(
					"click",
					options.onRemove,
				),
		)
	const hintLine =
		hint !== null &&
		Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(hint)
	return HStack(h, { gap: "4" }).children(
		Target(h, options, isInteractive),
		options.title === undefined
			? h.div.class("space-y-1.5").children(actions, hintLine)
			: [
					Spaced(h, { space: "1", fill: true }).children(
						Typography(h, {
							size: "sm",
							tone: "foreground",
							weight: "medium",
							as: "div",
						}).children(options.title),
						hintLine,
					),
					actions,
				],
		FileInput(h, {
			id: options.inputId,
			label: options.targetLabel,
			accept: ACCEPT,
			onChange: options.onFiles,
		}),
	)
}

/** "Type X to confirm." over its input. */
export const TypeToConfirmField = <M>(
	h: Html.H<M>,
	options: Readonly<{ id: string; expected: string; value: string; onInput: (value: string) => M }>,
) =>
	h.div.class("space-y-2").children(
		Label(h, { className: "text-xs" })
			.attr("for", options.id)
			.children(
				"Type ",
				Typography(h, { weight: "semibold", mono: true }).children(options.expected),
				" to confirm.",
			),
		Input(h, { id: options.id })
			.attrs({ placeholder: options.expected, autocomplete: "off" })
			.value(options.value)
			.on("input", ({ value }) => options.onInput(value)),
	)
