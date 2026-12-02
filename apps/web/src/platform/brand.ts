import { BRANDS, brandIdOf, type Brand, type BrandId } from "@maple/domain/brand"
import { MAPLE_MARK_PATH, SAFESIGHT_MARK_PATH } from "@maple/views/ui/icons.generated"

/** The brand this build ships as (`VITE_BRAND`); Maple unless the build says Safesight. */
export const BRAND: Brand = BRANDS[brandIdOf(import.meta.env.VITE_BRAND)]

export const isSafesight = (brand: Brand = BRAND): boolean => brand.id === "safesight"

const MARKS = {
	maple: { icon: "MapleMark", path: MAPLE_MARK_PATH, textClass: "text-brand-maple" },
	safesight: { icon: "SafesightMark", path: SAFESIGHT_MARK_PATH, textClass: "text-brand-safesight" },
} as const satisfies Record<BrandId, { icon: string; path: string; textClass: string }>

/** The brand's mark: its icon name, its path for hand-drawn SVGs, and its tint class. */
export const brandMark = (brand: Brand = BRAND) => MARKS[brand.id]
