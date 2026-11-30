import { z } from 'zod';
import { ToolDefinition } from '../../schemas';
import { SKILL_CATALOG, SKILL_REGISTRY, refreshSkillRegistry } from '../../skills-new';
import { normalizeSkillId } from '../../skills-new/routing';
import { matchesImportWorkspace } from '../../../imports/context';

export const skillLoaderTool: ToolDefinition = {
  name: 'get_skill_guidelines',
  description: 'Optionally load one exact specialized playbook only when the current user request clearly matches its catalog description. Do not call at task startup, for ordinary coding or questions, speculatively, or in a batch with other skills. Load immediately before the specialized action and at most once per skill per task. Use an exact ID from the current SKILL PATHWAYS catalog, including enabled imported skills.',
  category: 'core',
  inputSchema: z.object({
    skill_name: z.string().describe('The exact skill ID from the current workspace’s SKILL PATHWAYS catalog.')
  }),
  outputSchema: z.object({
    success: z.boolean(),
    guidelines: z.string().optional(),
    error: z.string().optional(),
    availableSkills: z.array(z.string()).optional(),
  }),
  execute: async (input: { skill_name: string }, context: any) => {
    refreshSkillRegistry();
    const skillId = normalizeSkillId(input.skill_name);
    const workspace = context?.workspacePath || context?.workspaceRoot;
    const skill = SKILL_REGISTRY[skillId];
    if (skill && !matchesImportWorkspace(String(skill.metadata?.workspace || '') || undefined, workspace)) {
      return { success: false, error: 'This imported skill belongs to another workspace. Select its project before loading it.' };
    }
    if (skill) {
      return { success: true, guidelines: skill.systemPromptAddendum };
    }
    const availableSkills = SKILL_CATALOG
      .filter(item => matchesImportWorkspace(String(SKILL_REGISTRY[item.id]?.metadata?.workspace || '') || undefined, workspace))
      .map(item => item.id);
    return { success: false, error: 'Skill is unavailable. Use an exact ID from the current skill catalog.', availableSkills };
  }
};
