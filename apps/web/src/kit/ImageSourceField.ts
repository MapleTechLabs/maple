// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An image a user uploads or links (a logo, a favicon). The field previews it and opens the dialog;
 * the dialog takes a picked or dropped file, or an https link. The parent owns the value, the
 * dialog, the link draft and the drag state, and reads a picked file itself. Ported from the Foldkit `imageSourceField`.
 */
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Separator } from "@maple/views/kit/Display"
import { FileInput } from "@maple/views/kit/FileInput"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { String as Str } from "effect"

/** How the image is previewed: a logo in a page header, or a favicon in a browser tab. */
export type ImageSourcePreview =
	| Readonly<{
			_tag: "Logo"
			/** The page colour behind the logo, as visitors see it. */ background: string
	  }>
	| Readonly<{ _tag: "Favicon"; /** The tab's title beside the icon. */ title: string }>

/** The hidden file input the dialog's drop zone opens. */
export const imageSourceInputId = (id: string): string => `${id}-file`

export type ImageSourceFieldOptions<M> = Readonly<{
	id: string
	label: string
	description: string
	/** An https URL, an uploaded `data:` URL, or empty. */
	value: string
	error: string | null
	preview: ImageSourcePreview
	accept: string
	isReadOnly: boolean
	onEdit: M
	onRemove: M
	onFiles: (files: ReadonlyArray<File>) => M
}>

/** A favicon in a browser window: its tab on the strip, joined to the page under it. */
const FaviconPreview = <M>(h: Html.H<M>, value: string, title: string) =>
	VStack(h, { as: "span", className: "size-full" }).children(
		HStack(h, { as: "span", align: "end", className: "h-10 shrink-0 px-3" }).children(
			HStack(h, {
				gap: "2",
				align: "center",
				as: "span",
				className: "h-8 w-52 max-w-full rounded-t-md bg-background px-3",
			}).children(
				h.img.attrs({ src: value, alt: "", class: "size-4 shrink-0 object-contain" }),
				Typography(h, {
					size: "xs",
					truncate: true,
					className: "flex-1 text-left font-prose",
				}).children(title),
				Icon(h, "XmarkIcon", { className: "size-3 shrink-0 text-muted-foreground" }),
			),
		),
		HStack(h, { as: "span", align: "center", grow: true, className: "bg-background px-3" }).children(
			// The address bar, as a quiet placeholder.
			h.span.attrs({ class: "h-5 w-2/3 rounded-full bg-muted", "aria-hidden": "true" }),
		),
	)

const PreviewOf = <M>(h: Html.H<M>, value: string, preview: ImageSourcePreview) =>
	preview._tag === "Favicon"
		? FaviconPreview(h, value, preview.title)
		: // The public page's header height, so the preview is the logo at its real size.
			h.img.attrs({ src: value, alt: "", class: "h-9 w-auto max-w-3/4 object-contain" })

/** A logo or favicon as visitors will see it; pressing it opens the dialog that changes it. */
export const ImageSourceField = <M>(h: Html.H<M>, options: ImageSourceFieldOptions<M>) => {
	const hasImage = options.value !== "" && options.error === null
	const isFavicon = options.preview._tag === "Favicon"
	const name = Str.toLowerCase(options.label)
	const look = cn(
		"relative flex w-full items-center justify-center overflow-hidden rounded-lg border",
		"h-24",
		isFavicon && hasImage && "items-stretch bg-muted",
		!hasImage && "border-dashed text-muted-foreground",
	)
	const background =
		hasImage && options.preview._tag === "Logo"
			? `--preview-bg: ${options.preview.background}; background-color: var(--preview-bg)`
			: undefined
	const content = hasImage
		? PreviewOf(h, options.value, options.preview)
		: HStack(h, { gap: "1.5", align: "center", as: "span" }).children(
				Icon(h, "PlusIcon", { className: "size-4" }),
				Typography(h, { size: "xs", className: "font-prose" }).children(`Add ${name}`),
			)
	return VStack(h, { gap: "2" })
		.id(options.id)
		.children(
			VStack(h, { gap: "0.5" }).children(
				Typography(h, { size: "sm", weight: "medium" }).children(options.label),
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(
					options.description,
				),
			),
			options.isReadOnly
				? h.div.attrs({ class: look, style: background }).children(content)
				: Pressable(h, {
						label: hasImage ? `Change ${name}` : `Add ${name}`,
						className: cn(look, "hover:border-border-strong active:border-border-strong"),
					})
						.attrs({ style: background })
						.on("click", options.onEdit)
						.children(content),
			options.error !== null &&
				Typography(h, { size: "xs", tone: "error", className: "font-prose" }).children(options.error),
			!options.isReadOnly &&
				options.value !== "" &&
				HStack(h, { gap: "3" }).children(
					TextLinkButton(h, { tone: "muted", className: "text-xs" })
						.on("click", options.onEdit)
						.children("Change"),
					TextLinkButton(h, { tone: "muted", className: "text-xs" })
						.on("click", options.onRemove)
						.children("Remove"),
				),
			FileInput(h, {
				id: imageSourceInputId(options.id),
				label: `Upload ${name}`,
				accept: options.accept,
				onChange: options.onFiles,
			}),
		)
}

export type ImageSourceDialogOptions<M> = Readonly<{
	id: string
	open: boolean
	onClose: M
	title: string
	/** What a file may be ("PNG, SVG or ICO, up to 128 KB"). */
	formats: string
	link: string
	/** The typed link's problem, or `null`. */
	linkError: string | null
	linkPlaceholder: string
	isDragging: boolean
	onBrowse: M
	onFiles: (files: ReadonlyArray<File>) => M
	onDragOver: M
	onDragLeave: M
	onLinkInput: (value: string) => M
	onSubmitLink: M
}>

/** Upload, drop or link an image: a file applies at once, a link on submit. */
export const ImageSourceDialog = <M>(h: Html.H<M>, options: ImageSourceDialogOptions<M>) => {
	const linkId = `${options.id}-link`
	return FormDialog(h, {
		id: options.id,
		open: options.open,
		onClose: options.onClose,
		title: options.title,
		onSubmit: options.onSubmitLink,
		submitLabel: "Use link",
		isSubmitDisabled: Str.trim(options.link) === "" || options.linkError !== null,
		className: "sm:max-w-md",
		fields: [
			h.div
				.dropTarget({ accepts: ["Files"], dropEffect: "copy" })
				.on("dragover", () => options.onDragOver)
				.on("dragleave", () => options.onDragLeave)
				.on("drop", ({ files }) => options.onFiles(files))
				.children(
					Pressable(h, {
						label: "Upload an image",
						className: cn(
							"flex h-36 w-full flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed px-4 font-prose hover:bg-surface-sunken active:bg-surface-sunken",
							options.isDragging && "border-primary bg-primary-a2 ring-2 ring-primary",
						),
					})
						.on("click", options.onBrowse)
						.children(
							Icon(h, "UploadIcon", { className: "size-5 text-muted-foreground" }),
							options.isDragging
								? Typography(h, { size: "sm", weight: "medium", tone: "primary" }).children(
										"Drop to upload",
									)
								: Typography(h, { size: "sm" }).children(
										"Drop an image here or ",
										Typography(h, {
											size: "sm",
											weight: "medium",
											tone: "primary",
										}).children("browse"),
									),
							Typography(h, { size: "xs", tone: "muted" }).children(options.formats),
						),
				),
			HStack(h, { gap: "3", align: "center" }).children(
				Separator(h, "horizontal", "flex-1"),
				Typography(h, { size: "xs", tone: "muted", className: "font-prose" }).children("or"),
				Separator(h, "horizontal", "flex-1"),
			),
			VStack(h, { gap: "1.5" }).children(
				Label(h, { className: "text-xs" }).attr("for", linkId).children("Link to an image"),
				Input(h, { id: linkId, type: "url" })
					.attrs({ placeholder: options.linkPlaceholder, autocomplete: "off" })
					.value(options.link)
					.on("input", ({ value }) => options.onLinkInput(value)),
				options.linkError !== null &&
					Typography(h, { size: "xs", tone: "error", className: "font-prose" }).children(
						options.linkError,
					),
			),
		],
	})
}
