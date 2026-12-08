// Framework-free state, ids and helpers the Effect UI kit reads.

export type { IconName } from "./icons.generated"

/** A colour style when the call site has a colour. */
export const iconColor = (
	color: string | undefined,
): Readonly<{ style?: Readonly<Record<string, string>> | undefined }> =>
	color === undefined ? {} : { style: { color } }
