// SPDX-License-Identifier: MPL-2.0
import { Popover as PopoverPrimitive } from "bits-ui";
import Content from "./popover-content.svelte";
import Trigger from "./popover-trigger.svelte";

const Root = PopoverPrimitive.Root;

export { Content as PopoverContent, Root as Popover, Trigger as PopoverTrigger };
