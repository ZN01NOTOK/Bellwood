import * as RadioGroup from "@radix-ui/react-radio-group";
import { useState, type ReactNode } from "react";
import type { PmId } from "../../shared/index.ts";
import type { CapabilityProjectOption } from "../capabilities-model.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { Check, ChevronDown } from "../ui/icons.ts";
import { CustomBadge } from "./CapabilitiesPanel.tsx";
import { InfoTabs } from "./InfoTabs.tsx";

export type CapabilityScopeChoice = "default" | "router" | "pm";

const CHOICES: readonly { value: CapabilityScopeChoice; label: string }[] = [
  { value: "router", label: "Router" },
  { value: "default", label: "Project defaults" },
  { value: "pm", label: "Project" },
];

function ProjectPicker({
  projects,
  value,
  customized,
  onChange,
}: {
  projects: readonly CapabilityProjectOption[];
  value: CapabilityProjectOption;
  customized: readonly PmId[] | undefined;
  onChange: (pmId: PmId) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={`Project: ${value.label}`}
        title={value.label}
        className="info-select touch-target flex h-8 max-w-full min-w-0 cursor-pointer items-center gap-1.5 px-2 text-minor"
      >
        <span className="min-w-0 truncate">{value.label}</span>
        <ChevronDown className="info-chevron size-3.5 shrink-0" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent aria-label="Projects" align="start" variant="menu">
        <RadioGroup.Root
          aria-label="Project"
          value={String(value.pmId)}
          onValueChange={(v) => {
            onChange(Number(v));
            setOpen(false);
          }}
          className="grid grid-cols-1 gap-0.5"
        >
          {projects.map((project) => (
            <RadioGroup.Item
              key={project.pmId}
              value={String(project.pmId)}
              title={project.label}
              className="flex min-h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-pill px-3 py-1 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px] pointer-coarse:min-h-11"
            >
              <span className="min-w-0 flex-1 truncate text-minor">{project.label}</span>
              {customized?.includes(project.pmId) === true && <CustomBadge />}
              {project.pmId === value.pmId && <Check className="size-4" aria-hidden="true" />}
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
      </PopoverContent>
    </Popover>
  );
}

export function CapabilityScopeSwitch({
  choice,
  project,
  projects,
  customized,
  onChoice,
  onProject,
  children,
}: {
  choice: CapabilityScopeChoice;
  project: CapabilityProjectOption | null;
  projects: readonly CapabilityProjectOption[];
  customized: readonly PmId[] | undefined;
  onChoice: (choice: CapabilityScopeChoice) => void;
  onProject: (pmId: PmId) => void;
  /** The selected scope's capabilities, shown in the panel the selected tab controls. */
  children: ReactNode;
}) {
  return (
    <InfoTabs
      label="Scope"
      value={choice}
      options={project === null ? CHOICES.slice(0, 2) : CHOICES}
      onChange={onChoice}
      aside={choice === "pm" && project !== null && <ProjectPicker projects={projects} value={project} customized={customized} onChange={onProject} />}
    >
      {children}
    </InfoTabs>
  );
}
