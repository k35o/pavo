// Instruction resolution: dependency graph from instructions/index.json,
// plus `./`-prefixed entries resolved against the target repo workspace so
// callers can keep their own viewpoint files without forking k8owl.

import fs from 'node:fs';
import path from 'node:path';

interface ManifestEntry {
  deps?: string[];
  skills?: string[];
}

export function skillsDir(actionPath: string): string {
  return path.join(actionPath, 'vendor', 'claude-plugins', 'plugins', 'practices', 'skills');
}

/**
 * @param actionPath k8owl repo checkout
 * @param requested comma-separated names / `./` workspace paths
 * @returns absolute instruction file paths and the practices skill names
 *   they pull in, each in load order with duplicates removed
 */
export function resolveInstructions(
  actionPath: string,
  requested: string,
  { workspace }: { workspace?: string | null } = {},
): { files: string[]; skills: string[] } {
  const manifestPath = path.join(actionPath, 'instructions', 'index.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, ManifestEntry>;
  const seen = new Set<string>();
  const files: string[] = [];
  const skills: string[] = [];

  const visit = (raw: string, stack: string[]): void => {
    const name = raw.trim();
    if (!name || seen.has(name)) return;
    if (stack.includes(name)) {
      throw new Error(`Circular instruction dependency: ${[...stack, name].join(' -> ')}`);
    }

    if (name.startsWith('./')) {
      if (!workspace) {
        throw new Error(`Workspace-relative instruction requires a checkout: ${name}`);
      }
      const file = path.resolve(workspace, name);
      if (!file.startsWith(path.resolve(workspace) + path.sep)) {
        throw new Error(`Instruction path escapes the workspace: ${name}`);
      }
      if (!fs.existsSync(file)) {
        throw new Error(`Workspace instruction not found: ${name}`);
      }
      // A symlink inside the workspace can still point outside it.
      const realFile = fs.realpathSync(file);
      const realWorkspace = fs.realpathSync(path.resolve(workspace));
      if (!realFile.startsWith(realWorkspace + path.sep)) {
        throw new Error(`Instruction path escapes the workspace (symlink): ${name}`);
      }
      seen.add(name);
      files.push(file);
      return;
    }

    // A typo'd name silently reviewing with fewer viewpoints is worse than a
    // red run, so unknown names and missing files are hard errors.
    if (!Object.hasOwn(manifest, name)) {
      throw new Error(`Unknown instruction: ${name} (known: ${Object.keys(manifest).join(', ')})`);
    }
    const entry = manifest[name] ?? {};
    for (const dep of entry.deps ?? []) {
      visit(dep, [...stack, name]);
    }
    const file = path.join(actionPath, 'instructions', `${name}.md`);
    if (!fs.existsSync(file)) {
      throw new Error(`Instruction file missing for "${name}": ${file}`);
    }
    for (const skill of entry.skills ?? []) {
      if (skills.includes(skill)) continue;
      if (!fs.existsSync(path.join(skillsDir(actionPath), skill, 'SKILL.md'))) {
        throw new Error(`Skill "${skill}" for "${name}" is missing (git submodule update --init?)`);
      }
      skills.push(skill);
    }
    seen.add(name);
    files.push(file);
  };

  for (const raw of requested.split(',')) {
    visit(raw, []);
  }
  return { files, skills };
}
