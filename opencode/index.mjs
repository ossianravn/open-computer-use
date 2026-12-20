// OpenCode v2 adapter: registers the open-cu skill and its MCP server.
// The server itself is the same bundled CLI every other client runs.
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Parse a YAML frontmatter scalar field, handling plain, quoted, and folded/literal multiline values. */
export function parseFrontmatterField(skill, field) {
  const frontmatter = skill.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!frontmatter) return undefined;
  const lines = frontmatter.split(/\r?\n/);
  const keyPattern = new RegExp(`^${field}:\\s*(.*)$`);

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(keyPattern);
    if (!match) continue;
    const raw = match[1].trim();

    // YAML block scalar: >, >-, >+, |, |-, |+ (optional indent digit).
    if (/^[>|][0-9]*[-+]?$/.test(raw)) {
      const folded = raw.startsWith('>');
      const block = [];
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() === '') block.push('');
        else if (/^\s+/.test(line)) block.push(line);
        else break;
      }
      const indents = block.filter((l) => l.trim() !== '').map((l) => l.match(/^(\s+)/)?.[1].length ?? 0);
      const minIndent = indents.length ? Math.min(...indents) : 0;
      const stripped = block.map((l) => (l.trim() === '' ? '' : l.slice(minIndent)));
      if (!folded) return stripped.join('\n').trim() || undefined;
      const paragraphs = [];
      let current = [];
      for (const line of stripped) {
        if (line === '') {
          if (current.length) paragraphs.push(current.join(' '));
          current = [];
        } else {
          current.push(line.trim());
        }
      }
      if (current.length) paragraphs.push(current.join(' '));
      return paragraphs.join('\n\n').trim() || undefined;
    }

    // Inline or multi-line continuation (plain or quoted).
    const parts = raw ? [raw] : [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (/^\s+\S/.test(line)) parts.push(line.trim());
      else break;
    }
    let value = parts.join(' ').trim();
    if (!value) return undefined;

    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1).replace(/\\(["\\ntr])/g, (_, ch) => ({ n: '\n', t: '\t', r: '\r' }[ch] ?? ch));
      }
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1).replace(/''/g, "'");
    }
    return value.trim() || undefined;
  }
  return undefined;
}

export default {
  id: 'open-cu',
  async setup(ctx) {
    const path = resolve(root, 'skills/open-cu/SKILL.md');
    const skill = await readFile(path, 'utf8');
    const description = parseFrontmatterField(skill, 'description');
    if (!description) throw new Error('The open-cu skill description is missing.');
    await ctx.skill.transform((editor) =>
      editor.add({
        id: 'open-cu',
        name: 'open-cu',
        description,
        path,
        content: skill.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, ''),
      }),
    );
    await ctx.mcp.transform((editor) => {
      // Keep a server the user configured themselves.
      if (!editor.get('open-cu')) {
        editor.set('open-cu', {
          type: 'local',
          command: ['node', resolve(root, 'dist/cli.mjs'), 'mcp'],
          protocol: 'auto',
        });
      }
    });
  },
};
