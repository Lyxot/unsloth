// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { ChevronDown, Settings2 } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton, SegmentedToggle } from "../ui";
import type { DisplayPrefs, OrderBy } from "./model";

const orders: { value: OrderBy; label: string }[] = [
  { value: "activity", label: "Last activity" },
  { value: "title", label: "Title" },
];
const lineItems: { key: keyof DisplayPrefs["secondLine"]; label: string }[] = [
  { key: "doing", label: "What it's doing" },
  { key: "branch", label: "Branch" },
  { key: "diff", label: "Diff size" },
  { key: "model", label: "Model" },
];
const toggles: {
  key: "subagents" | "needsYouFirst" | "showArchived";
  label: string;
}[] = [
  { key: "subagents", label: "Subagents under their chat" },
  { key: "needsYouFirst", label: "Chats that need you first" },
  { key: "showArchived", label: "Show archived" },
];

const FOCUS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-ui-12 font-medium text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  );
}

/** The sliders button in the list's header and the choices it opens. */
export function DisplayOptions({
  prefs,
  onChange,
  open,
  onOpenChange,
  container,
}: {
  prefs: DisplayPrefs;
  onChange: (change: Partial<DisplayPrefs>) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  container?: HTMLElement | null;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild={true}>
        <IconButton
          label="Display options"
          size="sm"
          className="text-coding-sidebar-muted aria-expanded:bg-nav-surface-hover aria-expanded:text-foreground"
        >
          <Settings2 strokeWidth={1.75} />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent
        // Down from the button and out over the page, as chat's header menus open.
        side="bottom"
        align="start"
        sideOffset={4}
        container={container}
        aria-label="Display options"
        className="w-70 gap-3.5 rounded-2xl border border-black/6 px-3.5 pt-2 pb-3 font-heading shadow-[var(--popup-shadow)] dark:border-white/6"
      >
        <h2 className="flex h-7 items-center text-ui-13p5 font-semibold">
          Display
        </h2>
        <SidebarDisplayControls prefs={prefs} onChange={onChange} />
      </PopoverContent>
    </Popover>
  );
}

export function SidebarDisplayControls({
  prefs,
  onChange,
}: {
  prefs: DisplayPrefs;
  onChange: (change: Partial<DisplayPrefs>) => void;
}) {
  const order = orders.find((item) => item.value === prefs.orderBy);
  return (
    <>
      <Field label="Group by">
        <SegmentedToggle
          label="Group by"
          size="lg"
          value={prefs.groupBy}
          options={[
            { value: "project", label: "Project" },
            { value: "status", label: "Status" },
            { value: "none", label: "None" },
          ]}
          onChange={(groupBy) => onChange({ groupBy })}
        />
      </Field>
      <Field label="Density">
        <SegmentedToggle
          label="Density"
          size="lg"
          value={prefs.density}
          options={[
            { value: "comfortable", label: "Comfortable" },
            { value: "compact", label: "Compact" },
          ]}
          onChange={(density) => onChange({ density })}
        />
      </Field>
      <div className="flex items-center justify-between">
        <span className="text-ui-13 text-nav-fg">Order by</span>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={`Order by ${order?.label ?? ""}`}
            className={cn(
              "flex h-6.5 items-center gap-[calc(5px*var(--ui-space-scale,1))] rounded-full bg-secondary pr-2 pl-2.5 text-ui-12p5 font-medium text-secondary-foreground",
              FOCUS,
            )}
          >
            {order?.label}
            <ChevronDown className="size-[calc(11px*var(--ui-space-scale,1))]" strokeWidth={2} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40 font-heading">
            <DropdownMenuRadioGroup
              value={prefs.orderBy}
              onValueChange={(value) =>
                onChange({ orderBy: value as OrderBy })
              }
            >
              {orders.map((item) => (
                <DropdownMenuRadioItem key={item.value} value={item.value}>
                  {item.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-ui-12 font-medium text-muted-foreground">
          Second line in comfortable
        </span>
        <div className="flex flex-wrap gap-1.5">
          {lineItems.map(({ key, label }) => {
            const pressed = prefs.secondLine[key];
            return (
              <button
                key={key}
                type="button"
                aria-pressed={pressed}
                onClick={() =>
                  onChange({
                    secondLine: { ...prefs.secondLine, [key]: !pressed },
                  })
                }
                className={cn(
                  "h-6.5 rounded-full px-2.5 text-ui-12p5 font-medium transition-colors",
                  FOCUS,
                  pressed
                    ? "bg-action text-background"
                    : "bg-secondary text-nav-fg hover:bg-nav-surface-hover",
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex flex-col gap-0.5">
        {toggles.map(({ key, label }) => (
          // biome-ignore lint/a11y/noLabelWithoutControl: the switch inside is the control.
          <label
            key={key}
            className="flex h-8 items-center justify-between text-ui-13 text-nav-fg"
          >
            {label}
            <Switch
              checked={prefs[key]}
              onCheckedChange={(checked) => onChange({ [key]: checked })}
            />
          </label>
        ))}
      </div>
    </>
  );
}
