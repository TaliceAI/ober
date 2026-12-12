export interface SkillDefinition {
  id: string;
  name: string;
  description: string;
  instructions: string;
  tags?: string[];
  enabled?: boolean;
  sourcePath?: string;
}

export class SkillManager {
  private readonly skills = new Map<string, SkillDefinition>();

  register(skill: SkillDefinition): this {
    this.skills.set(skill.id, {
      ...skill,
      enabled: skill.enabled ?? true,
    });
    return this;
  }

  unregister(id: string): boolean {
    return this.skills.delete(id);
  }

  get(id: string): SkillDefinition | undefined {
    return this.skills.get(id);
  }

  list(options?: { onlyEnabled?: boolean; tag?: string }): SkillDefinition[] {
    let items = Array.from(this.skills.values());
    if (options?.onlyEnabled) {
      items = items.filter((skill) => skill.enabled !== false);
    }
    if (options?.tag) {
      items = items.filter((skill) => skill.tags?.includes(options.tag!));
    }
    return items;
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const skill = this.skills.get(id);
    if (!skill) return false;
    skill.enabled = enabled;
    return true;
  }

  /**
   * Formats enabled skills into a prompt section for the agent system prompt.
   */
  buildPromptContext(skillIds?: string[]): string {
    const active = skillIds
      ? skillIds
          .map((id) => this.skills.get(id))
          .filter((s): s is SkillDefinition =>
            Boolean(s && s.enabled !== false),
          )
      : this.list({ onlyEnabled: true });

    if (active.length === 0) return "";

    const blocks = active.map(
      (skill) =>
        `### Skill: ${skill.name} (${skill.id})\n${skill.description}\n\n${skill.instructions}`,
    );
    return `## Active Skills\n\n${blocks.join("\n\n")}`;
  }
}
