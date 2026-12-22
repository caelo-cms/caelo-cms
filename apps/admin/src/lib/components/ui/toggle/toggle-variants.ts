// SPDX-License-Identifier: MPL-2.0
import { tv, type VariantProps } from "tailwind-variants";

/**
 * shadcn-svelte toggle variants: a two-state button (`aria-pressed`) for a
 * setting that stays on, never a main action. The on state is tinted with
 * the primary colour instead of the shadcn default `bg-accent`, which in
 * Caelo's light theme is nearly the page background, so on and off would
 * look the same.
 */
export const toggleVariants = tv({
  base: "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-sm font-medium text-muted-foreground ring-offset-background transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 data-[state=on]:bg-primary/10 data-[state=on]:text-foreground [&_svg]:size-4 [&_svg]:shrink-0",
  variants: {
    variant: {
      default: "bg-transparent",
      outline: "border border-border bg-background data-[state=on]:border-primary/50",
    },
    size: {
      default: "h-9 min-w-9 px-2.5",
      sm: "h-8 min-w-8 px-2.5 text-xs",
      lg: "h-10 min-w-10 px-3",
    },
  },
  defaultVariants: { variant: "default", size: "default" },
});

export type ToggleVariant = VariantProps<typeof toggleVariants>["variant"];
export type ToggleSize = VariantProps<typeof toggleVariants>["size"];
