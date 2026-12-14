export const MASK_PROPERTIES: ReadonlySet<string>
type Declaration = { readonly prop: string; readonly value: string; readonly important?: boolean | undefined }
export class AnimationTiming {
	add(decl: Declaration): void
}
export function checkDeclaration(
	decl: Declaration,
	mask: boolean,
	timing: AnimationTiming | undefined,
	report: (rule: string, message: string) => void,
): void
