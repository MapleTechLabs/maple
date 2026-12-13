import { Number as Num, String as Str } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

// A read-only value with a copy button, optionally masked. The parent owns the copy status and, for `masked`, whether the value is revealed.

/** `maskKey`: the readable prefix and the last four characters. */
export const maskKey = (key: string): string =>
	key.length <= 18
		? key
		: `${Str.slice(0, 14)(key)}${Str.repeat(Num.subtract(key.length, 18))("•")}${Str.slice(-4)(key)}`

/** `render={<InputGroupButton />}`: the xs input-group size classes join CopyButton's own. */
export const INPUT_GROUP_COPY_CLASS = "px-[calc(--spacing(2)-1px)] [&_svg:not([class*='size-'])]:size-3"
