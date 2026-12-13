// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Settings > Appearance: the brand (logos, tab icon), the theme and the links back to the customer's site. */
import {
	DEFAULT_STATUS_PAGE_THEME,
	resolveStatusPageTheme,
	STATUS_PAGE_HEX_COLOR_PATTERN,
	STATUS_PAGE_IMAGE_TYPES,
	STATUS_PAGE_MAX_IMAGE_BYTES,
	StatusPageThemeFont,
	StatusPageThemeRadius,
	type StatusPageThemeTokens,
} from "@maple/domain/status-page"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { ColorPicker } from "@maple/views/kit/ColorPicker"
import { Grid } from "@maple/views/kit/Grid"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import {
	type BrandingField,
	httpsIssue,
	type SettingsForm,
	settingsIssues,
	THEME_OVERRIDE_FIELDS,
	type ThemeColorField,
	themeColorIssues,
	themeContrastOf,
	type ThemeForm,
} from "../model/shared/form"
import { ImageSourceDialog, ImageSourceField } from "../../../kit/ImageSourceField"
import { SettingsSection } from "../../../kit/SettingsSection"
import { SwitchRow } from "../../../kit/SwitchRow"
import { SelectField, TextField } from "../shared/Fields"
import { APPEARANCES, PresetCards } from "../shared/Look"
import { brandingFieldId } from "./commands-local"
import { PREVIEW_FIELD_TARGETS } from "./core"
import { EditorMessage as Msg } from "./messages"
import { canManage, type Ctx } from "./reads"
import type { H } from "./view"

const RADII: ReadonlyArray<{ value: StatusPageThemeRadius; label: string }> = [
	{ value: "none", label: "Square" },
	{ value: "sm", label: "Small" },
	{ value: "md", label: "Medium" },
	{ value: "lg", label: "Large" },
]

const FONTS: ReadonlyArray<{ value: StatusPageThemeFont; label: string }> = [
	{ value: "sans", label: "Sans serif" },
	{ value: "serif", label: "Serif" },
	{ value: "mono", label: "Monospace" },
]

/** Each input's placeholder is the preset's own colour, from the token it overrides. */
const COLOR_FIELDS: ReadonlyArray<{
	field: ThemeColorField
	label: string
	token: keyof StatusPageThemeTokens
}> = [
	{ field: "accent", label: "Accent", token: "link" },
	{ field: "background", label: "Background", token: "bg" },
	{ field: "text", label: "Text", token: "fg" },
	{ field: "card", label: "Card", token: "card" },
	{ field: "border", label: "Border", token: "line" },
]

/** The preset's tokens in the page's mode (Auto shows the light ones). */
const presetTokens = (theme: ThemeForm): StatusPageThemeTokens => {
	const resolved = resolveStatusPageTheme({ ...DEFAULT_STATUS_PAGE_THEME, preset: theme.preset })
	return theme.appearance === "dark" ? resolved.dark : resolved.light
}

const isRadius = Schema.is(StatusPageThemeRadius)
const isFont = Schema.is(StatusPageThemeFont)
const isOverride = (field: ThemeColorField): boolean =>
	Arr.some(THEME_OVERRIDE_FIELDS, (override) => override === field)

const ColorField = (
	h: H,
	theme: ThemeForm,
	entry: (typeof COLOR_FIELDS)[number],
	error: string | null,
	isDisabled: boolean,
) => {
	const value = theme[entry.field]
	const preset = presetTokens(theme)[entry.token]
	// The picker opens on the colour in effect: the typed one, or the preset's when the field is empty.
	const picked = Str.trim(value) === "" || error !== null ? preset : Str.toLowerCase(Str.trim(value))
	return HStack(h, { gap: "2", align: "end" }).children(
		TextField(h, {
			id: `status-page-theme-${entry.field}`,
			label: entry.label,
			value,
			placeholder: preset,
			isMono: true,
			isDisabled,
			error,
			className: "flex-1",
			onInput: (next) => Msg.ChangedThemeColor({ field: entry.field, value: next }),
		}),
		!isDisabled &&
			ColorPicker(h, {
				id: `status-page-theme-${entry.field}-picker`,
				value: picked,
				label: `${entry.label} color`,
				onInput: (next) => Msg.ChangedThemeColor({ field: entry.field, value: next }),
			}),
	)
}

const BRANDING_IMAGES: ReadonlyArray<{
	field: BrandingField
	label: string
	description: string
	linkPlaceholder: string
}> = [
	{
		field: "logoUrl",
		label: "Logo",
		description: "In the page header.",
		linkPlaceholder: "https://acme.example/logo.svg",
	},
	{
		field: "logoDarkUrl",
		label: "Dark mode logo",
		description: "Optional. Replaces the logo on a dark page.",
		linkPlaceholder: "https://acme.example/logo-dark.svg",
	},
	{
		field: "faviconUrl",
		label: "Favicon",
		description: "In the browser tab and your list of status pages.",
		linkPlaceholder: "https://acme.example/favicon.png",
	},
]

const IMAGE_ACCEPT = Arr.join(STATUS_PAGE_IMAGE_TYPES, ",")
const IMAGE_FORMATS = `PNG, JPG, WebP, GIF, SVG or ICO · max ${Num.divideUnsafe(STATUS_PAGE_MAX_IMAGE_BYTES, 1024)} KB`

/** The page's own background behind each logo, so it previews as visitors see it. */
const logoBackground = (theme: ThemeForm, field: BrandingField): string => {
	const resolved = resolveStatusPageTheme({ ...DEFAULT_STATUS_PAGE_THEME, preset: theme.preset })
	const mode = field === "logoDarkUrl" || theme.appearance === "dark" ? "dark" : "light"
	// A forced appearance takes the custom background, as the page does; Auto keeps the preset's.
	const custom = Str.trim(theme.background)
	return theme.appearance === mode && STATUS_PAGE_HEX_COLOR_PATTERN.test(custom)
		? Str.toLowerCase(custom)
		: resolved[mode].bg
}

const BrandingImageField = (
	h: H,
	c: Ctx,
	form: SettingsForm,
	entry: (typeof BRANDING_IMAGES)[number],
	error: string | null,
) => {
	const field = entry.field
	return ImageSourceField(h, {
		id: brandingFieldId(field),
		label: entry.label,
		description: entry.description,
		value: Str.trim(form[field]),
		error,
		preview:
			field === "faviconUrl"
				? { _tag: "Favicon", title: Str.trim(form.name) === "" ? "Status" : Str.trim(form.name) }
				: { _tag: "Logo", background: logoBackground(form.theme, field) },
		accept: IMAGE_ACCEPT,
		isReadOnly: !canManage(c),
		onEdit: Msg.ClickedEditBrandingImage({ field }),
		onRemove: Msg.ClickedRemoveBrandingImage({ field }),
		onFiles: (files) => Msg.PickedBrandingImage({ field, files }),
	})
}

/** Upload, drop or link the image the dialog was opened on. */
export const BrandingImageDialog = (h: H, c: Ctx) => {
	const field = c.model.brandingDialogField
	const entry = Arr.findFirst(BRANDING_IMAGES, (image) => image.field === field)
	const link = Str.trim(c.model.brandingLink)
	return ImageSourceDialog(h, {
		id: "status-page-branding-image",
		open: c.model.isBrandingOpen,
		onClose: Msg.RequestedCloseBranding(),
		title: Option.match(entry, { onNone: () => "Image", onSome: (image) => image.label }),
		formats: IMAGE_FORMATS,
		link: c.model.brandingLink,
		linkError: link === "" ? null : httpsIssue(link),
		linkPlaceholder: Option.match(entry, {
			onNone: () => "https://",
			onSome: (image) => image.linkPlaceholder,
		}),
		isDragging: c.model.brandingDrag === field,
		onBrowse: Msg.ClickedPickBrandingImage({ field }),
		onFiles: (files) => Msg.PickedBrandingImage({ field, files }),
		onDragOver: Msg.DraggedOverBrandingImage({ field }),
		onDragLeave: Msg.LeftBrandingImage(),
		onLinkInput: (value) => Msg.ChangedBrandingLink({ value }),
		onSubmitLink: Msg.SubmittedBrandingLink(),
	})
}

/** The logos, tab icon and footer credit: what carries the brand besides the colours. */
export const BrandingSection = (h: H, c: Ctx, form: SettingsForm) => {
	const issues = settingsIssues(form)
	const field = (index: number) => {
		const entry = BRANDING_IMAGES[index]
		return entry === undefined ? [] : [BrandingImageField(h, c, form, entry, issues[entry.field])]
	}
	return SettingsSection(h, { id: "status-page-settings-branding", framed: false, title: "Branding" }, [
		VStack(h, { gap: "4" }).children(
			Grid(h, { sm: 2, gap: "6" }).children(...field(0), ...field(1)),
			Grid(h, { sm: 2, gap: "6" }).children(...field(2)),
			SwitchRow(h, {
				id: PREVIEW_FIELD_TARGETS.showPoweredBy.id,
				label: "Show powered by Maple",
				description: "A small credit in the page footer.",
				isChecked: form.showPoweredBy,
				isDisabled: !canManage(c),
				onToggle: Msg.ToggledPoweredBy(),
			}),
		),
	])
}

export const AppearanceSection = (h: H, c: Ctx, form: SettingsForm) => {
	const theme = form.theme
	const isReadOnly = !canManage(c)
	const isAuto = theme.appearance === "auto"
	const issues = themeColorIssues(theme)
	const contrast = themeContrastOf(theme)
	return SettingsSection(
		h,
		{
			id: "status-page-settings-appearance",
			framed: false,
			title: "Theme",
			description: ["Colors, corners and type of the public page."],
		},
		[
			VStack(h, { gap: "5" }).children(
				VStack(h, { gap: "1.5" }).children(
					Typography(h, { size: "xs", tone: "muted" }).children("Starting point"),
					PresetCards(h, {
						selected: theme.preset,
						isDisabled: isReadOnly,
						onPick: (preset) => Msg.PickedThemePreset({ preset }),
					}),
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"A starting point, not a lock-in. Everything below overrides it: colors, corners and font. Picking another theme resets corners and font and keeps your colors. Only the status colors (operational, degraded, outage, maintenance) always come from the theme.",
					),
				),
				VStack(h, { gap: "1.5" }).children(
					Typography(h, { size: "xs", tone: "muted" }).children("Mode"),
					SegmentedSelect(h, {
						size: "sm",
						ariaLabel: "Mode",
						className: "self-start",
						value: theme.appearance,
						onChange: (appearance) => Msg.PickedThemeAppearance({ appearance }),
						options: Arr.map(APPEARANCES, (option) => ({ ...option, isDisabled: isReadOnly })),
					}),
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						isAuto
							? "Follows each visitor's light or dark setting. Pick Light or Dark to set your own colors."
							: `Every visitor sees the ${theme.appearance} page.`,
					),
				),
				Grid(h, { sm: 2, gap: "4" }).children(
					Arr.map(COLOR_FIELDS, (entry) =>
						ColorField(
							h,
							theme,
							entry,
							issues[entry.field],
							isReadOnly || (isAuto && isOverride(entry.field)),
						),
					),
				),
				contrast !== null &&
					Alert(h, { variant: "warn", size: "sm" }).children(
						AlertTitle(h).children("Text is hard to read"),
						AlertDescription(h).children(contrast),
					),
				Grid(h, { sm: 2, gap: "4" }).children(
					SelectField(h, {
						id: "status-page-theme-radius",
						label: "Corners",
						value: theme.radius,
						entries: RADII,
						isDisabled: isReadOnly,
						onInput: (value) =>
							Msg.PickedThemeRadius({ radius: isRadius(value) ? value : theme.radius }),
					}),
					SelectField(h, {
						id: "status-page-theme-font",
						label: "Font",
						value: theme.font,
						entries: FONTS,
						isDisabled: isReadOnly,
						onInput: (value) => Msg.PickedThemeFont({ font: isFont(value) ? value : theme.font }),
					}),
				),
			),
		],
	)
}

const LINK_FIELDS: ReadonlyArray<{
	field: "websiteUrl" | "supportUrl" | "privacyUrl" | "termsUrl"
	id: string
	label: string
	placeholder: string
	hint: string
}> = [
	{
		field: "websiteUrl",
		id: PREVIEW_FIELD_TARGETS.websiteUrl.id,
		label: "Website URL",
		placeholder: "https://acme.example",
		hint: "In the page header as Visit website.",
	},
	{
		field: "supportUrl",
		id: PREVIEW_FIELD_TARGETS.supportUrl.id,
		label: "Support URL",
		placeholder: "https://acme.example/support",
		hint: "In the page header as Contact support.",
	},
	{
		field: "privacyUrl",
		id: PREVIEW_FIELD_TARGETS.privacyUrl.id,
		label: "Privacy policy URL",
		placeholder: "https://acme.example/privacy",
		hint: "In the page footer.",
	},
	{
		field: "termsUrl",
		id: PREVIEW_FIELD_TARGETS.termsUrl.id,
		label: "Terms of service URL",
		placeholder: "https://acme.example/terms",
		hint: "In the page footer.",
	},
]

/** The header and footer links back to the customer's own site. */
export const LinksSection = (h: H, c: Ctx, form: SettingsForm) => {
	const issues = settingsIssues(form)
	return SettingsSection(
		h,
		{
			id: "status-page-settings-links",
			framed: false,
			title: "Links",
			description: ["Links on the page back to your own site. Leave one empty to hide it."],
		},
		[
			Grid(h, { sm: 2, gapX: "4", gapY: "6" }).children(
				Arr.map(LINK_FIELDS, (entry) =>
					TextField(h, {
						id: entry.id,
						label: entry.label,
						value: form[entry.field],
						placeholder: entry.placeholder,
						isDisabled: !canManage(c),
						error: issues[entry.field],
						hint: entry.hint,
						onInput: (value) => Msg.ChangedSetting({ field: entry.field, value }),
					}),
				),
			),
		],
	)
}
