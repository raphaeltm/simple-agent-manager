import type { AgentSkill } from '@simple-agent-manager/shared';
import { Zap } from 'lucide-react';
import { type FC } from 'react';

import { expectJsonRecord } from '../../lib/runtime-validation';
import { formatRequiredOs } from '../resource-requirements';

interface SkillSelectorProps {
  skills: AgentSkill[];
  selectedSkillId: string | null;
  onChange: (skillId: string | null) => void;
  disabled?: boolean;
  compact?: boolean;
  id?: string;
  /**
   * Keep a blank line below the select when no skill is chosen, so picking one does not
   * shift the layout. Right in the composer, where the selector sits in a fixed row; set
   * it false inside a scrollable sheet, where the reserved line reads as a dead gap.
   */
  reserveDescriptionSpace?: boolean;
}

function formatResourceSummary(skill: AgentSkill | null) {
  if (!skill?.resourceRequirementsJson) return null;
  try {
    // expectJsonRecord throws for non-object JSON (arrays, primitives, null),
    // which the catch below treats the same as invalid JSON — no summary.
    const req = expectJsonRecord(
      JSON.parse(skill.resourceRequirementsJson) as unknown,
      'skill.resourceRequirementsJson'
    );
    return (
      [
        formatRequiredOs(req.requiredOs),
        typeof req.minVcpu === 'number' ? `${req.minVcpu} vCPU` : null,
        typeof req.minMemoryGb === 'number' ? `${req.minMemoryGb} GB RAM` : null,
        typeof req.minDiskGb === 'number' ? `${req.minDiskGb} GB disk` : null,
      ]
        .filter(Boolean)
        .join(' · ') || null
    );
  } catch {
    return null;
  }
}

export const SkillSelector: FC<SkillSelectorProps> = ({
  skills,
  selectedSkillId,
  onChange,
  disabled = false,
  compact = false,
  id,
  reserveDescriptionSpace = true,
}) => {
  const selected = selectedSkillId
    ? (skills.find((skill) => skill.id === selectedSkillId) ?? null)
    : null;
  const summary = formatResourceSummary(selected);
  const classes = compact
    ? 'min-h-11 px-2 py-1.5 border border-border-default rounded-md bg-page text-fg-primary text-xs cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sam-color-focus-ring)]'
    : 'w-full py-2.5 px-3 border border-border-default rounded-md bg-surface text-fg-primary min-h-11';

  return (
    <div className="grid gap-1">
      <div className="relative flex items-center">
        <Zap
          size={compact ? 14 : 16}
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 text-fg-muted"
        />
        <select
          id={id}
          value={selectedSkillId ?? ''}
          onChange={(event) => onChange(event.target.value || null)}
          disabled={disabled}
          aria-label="Skill"
          className={`min-w-0 max-w-full ${classes} ${compact ? 'pl-7' : 'pl-9'}`}
        >
          <option value="">No skill</option>
          {skills.map((skill) => (
            <option key={skill.id} value={skill.id}>
              {skill.name}
            </option>
          ))}
        </select>
      </div>
      {selected ? (
        <div className="text-xs text-fg-muted line-clamp-2">
          {selected.description || 'Skill selected'}
          {summary ? ` · ${summary}` : ''}
        </div>
      ) : reserveDescriptionSpace ? (
        <div aria-hidden="true" className="text-xs text-transparent">
          No skill selected
        </div>
      ) : null}
    </div>
  );
};

export { formatResourceSummary };
