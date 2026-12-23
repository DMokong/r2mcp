import { fileURLToPath } from 'node:url';
import type { SkillCatalog, SkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';

/** The skills this package ships for remote clients (dist/skills once built). */
const PACKAGED_SKILLS = fileURLToPath(new URL('./skills', import.meta.url));

/**
 * Loads the packaged skills, plus those in `extraDir` if given, as static
 * manifests (a SHA-256 digest and a size per file).
 *
 * Everything is read here, once: requests are answered from memory, so no
 * request can reach the file system, and the files always match their digests.
 * An edit shows after a restart.
 *
 * A skill that cannot be served is logged and left out, because the memory
 * tools are worth serving without it. An `extraDir` that cannot be read throws.
 */
export async function loadRemoteSkills(extraDir?: string): Promise<SkillCatalog> {
  const roots = [PACKAGED_SKILLS, ...(extraDir ? [extraDir] : [])].map(nodeSkillFiles);
  const catalog = await SkillsExtension.load(await mergeSkillFiles(roots), {
    onWarning: ({ path, message }) => warn(path, message),
  });
  const names = catalog.entries.map((entry) => entry.frontmatter.name);
  console.error(`[r2mcp-remote] skills: ${names.join(', ')}`);
  return catalog;
}

/** One view over several directories of skills, which keeps the bytes it has read. */
async function mergeSkillFiles(roots: SkillFiles[]): Promise<SkillFiles> {
  const owner = new Map<string, SkillFiles>();
  const folders: Awaited<ReturnType<SkillFiles['list']>> = [];
  for (const root of roots) {
    for (const entry of await root.list('')) {
      if (entry.kind !== 'directory') continue;
      if (owner.has(entry.name)) {
        warn(entry.name, 'a packaged skill has this name (skill skipped)');
        continue;
      }
      owner.set(entry.name, root);
      folders.push(entry);
    }
  }
  const ownerOf = (path: string): SkillFiles => {
    const root = owner.get(path.split('/')[0]);
    if (!root) throw new Error(`no skill folder holds ${path}`);
    return root;
  };
  const bytes = new Map<string, Uint8Array>();
  return {
    list: async (dir) => (dir === '' ? folders : ownerOf(dir).list(dir)),
    read: async (path) => {
      const content = bytes.get(path) ?? (await ownerOf(path).read(path));
      bytes.set(path, content);
      return content;
    },
  };
}

function warn(path: string, message: string): void {
  console.error(`[r2mcp-remote] skill ${path}: ${message}`);
}
