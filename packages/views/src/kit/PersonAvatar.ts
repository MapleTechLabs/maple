import type { Html } from "effect/ui/html"
import { initialsFrom } from "@maple/ui/lib/initials"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { warmAvatarTone } from "./avatar-tone"
import type { PersonCardPerson } from "./person-avatar.helpers"
import { AvatarFallback } from "./Display"
import { HStack, VStack } from "./Stack"
import { personTrigger } from "./TooltipTrigger"
import { Typography } from "./Typography"

// `PersonAvatar`, `PersonLabel`, `PersonCard` and `PersonAvatarStack` (Effect UI): a member of the
// org as a warm initials tile (or their own image), as `../ui/person-avatar` draws them.

export type { PersonCardPerson } from "./person-avatar.helpers"

const SIZE = {
	xs: { frame: "size-5", initials: "xs" },
	sm: { frame: "size-6", initials: "sm" },
	md: { frame: "size-8", initials: "default" },
} as const

export type PersonAvatarSize = keyof typeof SIZE

export type PersonAvatarOptions = Readonly<{
	name: string
	imageUrl?: string | undefined
	size?: PersonAvatarSize | undefined
	className?: string | undefined
}>

/** A member's avatar: their uploaded image, else the warm initials tile seeded by their name. */
export const PersonAvatar = <M>(h: Html.H<M>, options: PersonAvatarOptions) =>
	AvatarFallback(
		h,
		{
			className: cn(SIZE[options.size ?? "sm"].frame, "shrink-0", options.className),
			size: SIZE[options.size ?? "sm"].initials,
			fallbackClassName: `font-medium ${warmAvatarTone(options.name)}`,
			imageUrl: options.imageUrl ?? "",
		},
		initialsFrom(options.name),
	)

export type PersonLabelOptions = Readonly<{
	name: string
	imageUrl?: string | undefined
	detail?: string | undefined
	size?: PersonAvatarSize | undefined
}>

/** Avatar, name and an optional muted line under it ("until Mon 09:00"), truncating in a row. */
export const PersonLabel = <M>(h: Html.H<M>, options: PersonLabelOptions) =>
	HStack(h, { gap: "2", shrink: true }).children(
		PersonAvatar(h, { name: options.name, imageUrl: options.imageUrl, size: options.size }),
		options.detail === undefined
			? Typography(h, { size: "sm", truncate: true }).children(options.name)
			: VStack(h, { gap: "0", shrink: true }).children(
					Typography(h, { size: "sm", truncate: true }).children(options.name),
					Typography(h, { size: "xs", tone: "muted", truncate: true, numeric: true }).children(
						options.detail,
					),
				),
	)

/** The app tooltip's person card: a larger avatar beside the name and detail. */
export const PersonCard = <M>(h: Html.H<M>, person: PersonCardPerson) =>
	h.div
		.attrs({ class: "flex items-center gap-2.5 py-1 pe-1", "data-slot": "person-card" })
		.children(
			PersonAvatar(h, { name: person.name, imageUrl: person.imageUrl, size: "md" }),
			VStack(h, { gap: "0", shrink: true }).children(
				Typography(h, { size: "sm", weight: "medium", truncate: true }).children(person.name),
				person.detail !== undefined &&
					Typography(h, { size: "xs", tone: "muted", truncate: true }).children(person.detail),
			),
		)

export type PersonAvatarStackOptions = Readonly<{
	people: ReadonlyArray<PersonCardPerson>
	total: number
	max?: number | undefined
	label: string
}>

const STACK_AVATAR =
	"relative inline-flex rounded-full ring-2 ring-background outline-none motion-safe:transition-transform hover:z-10 active:z-10 motion-safe:hover:-translate-y-px motion-safe:active:-translate-y-px focus-visible:z-10 focus-visible:ring-ring"

const STACK_REST =
	"relative flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-medium tabular-nums text-muted-foreground ring-2 ring-background"

/**
 * Overlapping avatars of the first few people, each opening their person card on hover or focus,
 * then "+N" for the rest of `total`.
 */
export const PersonAvatarStack = <M>(h: Html.H<M>, options: PersonAvatarStackOptions) => {
	const shown = Arr.take(options.people, options.max ?? 4)
	const rest = Num.ReducerMax.combine(0, Num.subtract(options.total, shown.length))
	return h.div
		.attrs({
			class: "flex items-center -space-x-1",
			role: "group",
			"aria-label": options.label,
			"data-slot": "person-avatar-stack",
		})
		.children(
			Arr.map(shown, (person) =>
				h.span
					.attrs({ class: STACK_AVATAR, tabindex: "0", "aria-label": person.name })
					.attrs(personTrigger(person))
					.children(PersonAvatar(h, { name: person.name, imageUrl: person.imageUrl })),
			),
			rest !== 0 && h.span.class(STACK_REST).children(`+${rest}`),
		)
}
