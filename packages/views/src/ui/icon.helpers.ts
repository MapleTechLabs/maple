// The framework-free part of `./icon`: what Effect UI code takes from it.

export type { IconName } from "./icons.generated"

/** A colour style when the call site has a colour. */
export const iconColor = (
	color: string | undefined,
): Readonly<{ style?: Readonly<Record<string, string>> | undefined }> =>
	color === undefined ? {} : { style: { color } }
