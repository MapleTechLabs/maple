// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { ManifestGlyph } from "@maple/views/kit/ManifestGlyph"
import type { CatalogEntry } from "../../page/integrations/catalog"
import type { IntegrationBrand } from "../../page/kit/integration-empty"
import { IntegrationIconPlate } from "./IntegrationEmpty"

// A catalog entry's mark (Effect UI), as `page/integrations/view-entry`: a generated icon, or a chat
// connector's manifest paths.

/** A catalog entry's mark: its generated icon, or its manifest glyph. */
export const EntryGlyph = <M>(
	h: Html.H<M>,
	entry: CatalogEntry,
	size: number | undefined,
	options: Readonly<{ className?: string; monochrome?: boolean }> = {},
) =>
	entry.icon._tag === "Named"
		? Icon(h, entry.icon.name, { size, className: options.className })
		: ManifestGlyph(h, entry.icon.icon, size ?? 24, options)

/** The entry as an integration brand; a manifest mark stands on the grid icon's slot. */
export const entryBrandOf = (entry: CatalogEntry): IntegrationBrand => {
	const icon = entry.icon._tag === "Named" ? entry.icon.name : "GridIcon"
	return entry.iconClassName === undefined
		? { icon, accent: entry.accent }
		: { icon, accent: entry.accent, iconClassName: entry.iconClassName }
}

/** `IntegrationIconPlate` for a catalog entry. */
export const EntryPlate = <M>(
	h: Html.H<M>,
	entry: CatalogEntry,
	options: Readonly<{ size?: number; plateClassName?: string }>,
) =>
	IntegrationIconPlate(
		h,
		entryBrandOf(entry),
		entry.icon._tag === "Manifest"
			? { ...options, glyph: ManifestGlyph(h, entry.icon.icon, options.size ?? 22) }
			: options,
	)
