export const checkboxStyles =
	"relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-sm border border-control-edge bg-background not-dark:bg-clip-padding shadow-raised outline-none ring-ring before:pointer-events-none before:absolute before:inset-0 before:rounded-sm-inset pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 not-data-disabled:not-data-checked:not-data-indeterminate:not-aria-invalid:before:shadow-control not-data-disabled:not-data-checked:not-data-indeterminate:not-aria-invalid:hover:border-control-edge-hover not-data-disabled:not-data-checked:not-data-indeterminate:not-aria-invalid:active:border-control-edge-hover focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-background aria-invalid:border-destructive-a4 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive-a4 data-disabled:cursor-not-allowed data-disabled:opacity-64 sm:size-4 dark:not-data-checked:bg-input/32 dark:aria-invalid:ring-destructive-a3 [[data-disabled],[data-checked],[data-indeterminate],[aria-invalid]]:shadow-none"

export const checkboxIndicatorStyles =
	"absolute -inset-px flex items-center justify-center rounded-sm text-primary-foreground data-unchecked:hidden data-checked:bg-primary data-indeterminate:bg-primary"

export const checkboxIconStyles = "size-3.5 sm:size-3"

// The mark draws itself in, only under the user's own press: focus is on the box, or on the hidden
// input beside it after a press on the label. A page that mounts checked boxes stays still.
export const checkboxPathStyles =
	"[stroke-dasharray:1] transition-[stroke-dashoffset] duration-200 ease-out motion-reduce:transition-none in-focus:starting:[stroke-dashoffset:1] in-[[role=checkbox]:has(+input:focus)]:starting:[stroke-dashoffset:1]"
