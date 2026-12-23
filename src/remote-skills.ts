import { fileURLToPath } from 'node:url';
import type {
  SkillCatalog,
  SkillFiles,
  SkillWarning,
} from '@modelcontextprotocol/server/ext/skills';
import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';

/** The skills this package ships for remote clients (dist/skills once built). */
const PACKAGED_SKILLS = fileURLToPath(new URL('./skills', import.meta.url));

/**
 * Loads the packaged skills, plus those in `extraDir` if given, as static
 * manifests (a SHA-256 digest and a size per file). A skill is a folder
 * directly in one of these directories, with its SKILL.md directly inside.
 *
 * Everything is read here, once: requests are answered from memory, so no
 * request can reach the file system, and the files always match their digests.
 * An edit shows after a restart.
 *
 * Never rejects, because the memory tools matter more than any skill. A problem
 * is logged and costs only the skill or directory it is in; `undefined` means
 * that there is no catalog at all.
 */
export async function loadRemoteSkills(extraDir?: string): Promise<SkillCatalog | undefined> {
  const folders = new Map<string, SkillFiles>();
  for (const dir of [PACKAGED_SKILLS, ...(extraDir ? [extraDir] : [])]) {
    const files = nodeSkillFiles(dir);
    let entries: Awaited<ReturnType<SkillFiles['list']>>;
    try {
      entries = await files.list('');
    } catch (err) {
      log(`cannot read the skills directory ${dir}: ${errMsg(err)}`);
      continue;
    }
    for (const { name, kind } of entries) {
      if (kind !== 'directory') continue;
      if (folders.has(name)) {
        warn({ path: name, message: 'a packaged skill has this name (skill skipped)' });
        continue;
      }
      const folder = await loadFolder(name, files);
      if (folder) folders.set(name, folder);
    }
  }

  try {
    const catalog = await SkillsExtension.load(combine(folders), { onWarning: () => {} });
    log(`skills: ${catalog.entries.map((entry) => entry.frontmatter.name).join(', ')}`);
    return catalog;
  } catch (err) {
    log(`serving the tools without skills: ${errMsg(err)}`);
    return undefined;
  }
}

/** Reads one skill folder into memory, or logs why it cannot be served. */
async function loadFolder(name: string, files: SkillFiles): Promise<SkillFiles | undefined> {
  const folder = inMemory(files);
  let warned = false;
  try {
    // Loading it alone keeps a failure here from rejecting the other skills.
    const { entries } = await SkillsExtension.load(combine(new Map([[name, folder]])), {
      onWarning: (warning) => {
        warned = true;
        warn(warning);
      },
    });
    if (entries.length === 1 && entries[0].uri === `skill://${name}/SKILL.md`) return folder;
    // The SDK also finds skills in subfolders, where two could share a name.
    if (entries.length > 0 || !warned) {
      const message = 'must hold one SKILL.md, directly in the folder (skill skipped)';
      warn({ path: name, message });
    }
  } catch (err) {
    warn({ path: name, message: `${errMsg(err)} (skill skipped)` });
  }
  return undefined;
}

/** Keeps every listing and file it has read, so a second load needs no disk. */
function inMemory(files: SkillFiles): SkillFiles {
  const lists = new Map<string, ReturnType<SkillFiles['list']>>();
  const bytes = new Map<string, ReturnType<SkillFiles['read']>>();
  return {
    list: (dir) => remembered(lists, dir, () => files.list(dir)),
    read: (path) => remembered(bytes, path, () => files.read(path)),
  };
}

function remembered<T>(cache: Map<string, T>, key: string, load: () => T): T {
  const value = cache.get(key) ?? load();
  cache.set(key, value);
  return value;
}

/** One view over skill folders that may come from different directories. */
function combine(folders: Map<string, SkillFiles>): SkillFiles {
  const holding = (path: string): SkillFiles => {
    const folder = folders.get(path.split('/')[0]);
    if (!folder) throw new Error(`no skill folder holds ${path}`);
    return folder;
  };
  return {
    list: async (dir) =>
      dir === ''
        ? [...folders.keys()].map((name) => ({ name, kind: 'directory' }))
        : holding(dir).list(dir),
    read: async (path) => holding(path).read(path),
  };
}

function warn({ path, message }: SkillWarning): void {
  log(`skill ${path}: ${message}`);
}

function log(message: string): void {
  console.error(`[r2mcp-remote] ${message.replace(/\s*\n\s*/g, ' ')}`);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
