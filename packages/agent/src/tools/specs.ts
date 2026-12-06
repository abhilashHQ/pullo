import type { ToolSpec } from '@pullo/llm';
import { z } from 'zod';
import type { AgentMode, ToolName } from '../types.ts';
import { TOOLS } from './definitions.ts';

export const TOOL_NAMES = Object.keys(TOOLS) as ToolName[];

export const READ_ONLY_TOOL_NAMES: readonly ToolName[] = ['grep', 'glob', 'view_file'];

export const EDIT_TOOL_NAMES: readonly ToolName[] = ['str_replace_edit', 'create_file'];

/** Whether a call needs the user's approval in this mode. */
export function needsApproval(name: string, mode: AgentMode): boolean {
  if (mode === 'auto' || mode === 'plan') return false;
  if ((READ_ONLY_TOOL_NAMES as readonly string[]).includes(name)) return false;
  if (mode === 'edits' && (EDIT_TOOL_NAMES as readonly string[]).includes(name)) return false;
  return true;
}

export function toolSpec(name: ToolName): ToolSpec {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(TOOLS[name].schema, { io: 'input' });
  return { name, description: TOOLS[name].description, inputSchema };
}

export function toolSpecs(names: readonly ToolName[] = TOOL_NAMES): ToolSpec[] {
  return names.map(toolSpec);
}
