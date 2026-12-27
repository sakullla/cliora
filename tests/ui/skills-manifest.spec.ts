import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

// The library as one list; from about 1100px it stands beside the open entry (library-tags and library-rules cover that).
test.beforeEach(({ page }) => page.setViewportSize({ width: 1104, height: 720 }));

type Manifest = { name: string | null; description: string; license: string | null; compatibility: string | null; metadata: Array<{ key: string; value: string }>; allowedTools: string[]; extra: Array<{ key: string; value: string }>; bodyLine: number; issues: Array<{ code: string; limit: number | null; actual: number | null }> };

const manifest = (fields: Partial<Manifest>): Manifest => ({ name: null, description: '', license: null, compatibility: null, metadata: [], allowedTools: [], extra: [], bodyLine: 0, issues: [], ...fields });
const issue = (code: string, limit: number | null = null, actual: number | null = null) => ({ code, limit, actual });

const PDF = '---\nname: pdf-processing\ndescription: Extract PDFs.\nlicense: Apache-2.0\nmetadata:\n  author: example-org\n  version: "1.0"\nallowed-tools: Bash(git:*) Read\n---\n# PDF guide\n\nUse the scripts. Read [the reference](references/REFERENCE.md), run `scripts/extract.py`, follow [shared usage](../_shared/core.md#usage) and skip [a missing note](references/nope.md).\n';
const MINIMAL = '---\nname: minimal\ndescription: Only the basics.\n---\n# Minimal body\n';
const CRUD = '---\nname: other-name\ndescription:\n---\n# page\n';
const CRUD_FIXED = '---\nname: crud-page\ndescription: Builds CRUD pages.\n---\n# page\n';
const BROKEN = '---\nname: [broken\n---\n# Broken body\n';

/** One synthetic native store: documents by path, a manifest per document text, and attachments per path. */
async function mockSkills(page: Page, options: { remote?: boolean } = {}) {
  await page.addInitScript(({ docs, manifests }) => {
    const root = '/tmp/.codex/skills';
    const documents: Record<string, string> = Object.fromEntries(Object.entries(docs).map(([name, text]) => [`${root}/${name}`, text]));
    const issuesOf = (text: string) => (manifests[text]?.issues ?? []).map((item: { code: string }) => item.code);
    const entries = Object.keys(docs).map(name => ({ name, path: `${root}/${name}`, digest: null, state: 'external', detail: manifests[docs[name]]?.description ?? '', packageId: null, source: 'writable', issues: issuesOf(docs[name]) }));
    // A store saved before issues existed has no `issues` field.
    entries.push({ name: 'legacy', path: `${root}/legacy`, digest: null, state: 'external', detail: 'Old store entry', packageId: null, source: 'writable' } as never);
    documents[`${root}/legacy`] = '# legacy\n';
    const attachments: Record<string, unknown> = {
      [`${root}/pdf-processing`]: { truncated: false, files: [
        { path: 'assets/logo.png', size: 7, readable: true, detail: '' },
        { path: 'notes.txt', size: 4, readable: true, detail: '' },
        { path: 'references/REFERENCE.md', size: 12, readable: true, detail: '' },
        { path: 'references/escape.md', size: null, readable: false, detail: '符号链接不读取' },
        { path: 'scripts/extract.py', size: 12, readable: true, detail: '' },
      ] },
      [`${root}/crud-page`]: { truncated: true, files: [{ path: 'scripts/a.py', size: 1, readable: true, detail: '' }] },
    };
    const previews: Record<string, { path: string; size: number; digest: string | null; text: string | null }> = {
      'scripts/extract.py': { path: 'scripts/extract.py', size: 12, digest: 'a'.repeat(64), text: "print('hi')\n" },
      'assets/logo.png': { path: 'assets/logo.png', size: 7, digest: 'b'.repeat(64), text: null },
      'notes.txt': { path: 'notes.txt', size: 4, digest: 'c'.repeat(64), text: 'note' },
      'references/REFERENCE.md': { path: 'references/REFERENCE.md', size: 12, digest: 'd'.repeat(64), text: '# Reference\n\nBack to [the core](../../_shared/core.md#用法).\n' },
      '../_shared/core.md': { path: '../_shared/core.md', size: 40, digest: 'e'.repeat(64), text: `# Core\n\n${'Intro line.\n\n'.repeat(40)}## 用法\n\n中文说明。\n\n${'Intro line.\n\n'.repeat(40)}## Usage\n\nUsage details.\n` },
    };
    /** Joins like the backend: from the referencing file's folder, then a unique bare name. */
    const resolveTarget = (from: string, target: string) => {
      const file = target.split('#')[0];
      const parts = from.split('/').slice(0, -1);
      for (const part of file.split('/')) { if (part === '..') { if (parts.length && parts.at(-1) !== '..') parts.pop(); else parts.push('..'); } else if (part && part !== '.') parts.push(part); }
      const joined = parts.join('/');
      if (previews[joined]) return joined;
      const named = Object.keys(previews).filter(path => !file.includes('/') && path.split('/').pop() === file);
      return named.length === 1 ? named[0] : null;
    };
    const calls: string[] = [];
    Object.assign(window, {
      isTauri: true,
      __skillCalls: calls,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        calls.push(command);
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], remoteResources: { mcp: null, skillRoot: '.codex/skills', agentRoot: '.codex/agents', agentExtension: 'toml' }, nativeConfig: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '尚未安装' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null }, profiles: [], common: null, binding: null, effectiveContextId: null, snapshots: [], recoveryNeeded: [], customPath: null };
        if (command === 'scan_native_skills') return entries.map(entry => ({ ...entry }));
        if (command === 'read_native_skill') return { name: String(args.directory).split('/').pop(), path: args.directory, content: documents[args.directory] ?? '' };
        if (command === 'analyze_skill_document') return manifests[args.content] ?? { name: null, description: '', license: null, compatibility: null, metadata: [], allowedTools: [], extra: [], bodyLine: 0, issues: [{ code: 'frontmatter_missing', limit: null, actual: null }] };
        if (command === 'save_native_skill') {
          documents[args.directory] = args.content;
          const entry = entries.find(item => item.path === args.directory);
          if (entry) entry.issues = issuesOf(args.content);
          return null;
        }
        if (command === 'list_native_skill_files') return attachments[args.directory] ?? { files: [], truncated: false };
        if (command === 'read_native_skill_file') return previews[args.path];
        if (command === 'read_native_skill_reference') { if (!previews[args.path]) throw new Error('引用文件不存在，或不在可读取范围内'); return previews[args.path]; }
        if (command === 'resolve_native_skill_references') return args.targets.map((target: string) => resolveTarget(args.from, target));
        if (command === 'list_skill_packages') return [{ id: 'flagged', name: 'flagged', description: 'Has notes', compatibility: null, source: 'local', digest: 'd', fileCount: 1, updatedAt: 0, inLibrary: true, issues: ['name_mismatch'] }, { id: 'clean', name: 'clean', description: 'All good', compatibility: null, source: 'local', digest: 'e', fileCount: 1, updatedAt: 0, inLibrary: true, issues: [] }];
        if (command === 'get_skill_enabled') return false;
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:dialog|open') return 'C:/fixtures/skills.zip';
        if (command === 'list_skill_zip_entries') return ['pdf-processing'];
        if (command === 'preview_skill_local_zip') return { name: 'pdf-processing', source: args.source, digest: 'new', existingDigest: 'old', fileCount: 3, changes: [], compatibility: null, manifest: manifests[docs['pdf-processing']] };
        if (command.startsWith('list_')) return [];
        return null;
      } },
    });
  }, {
    docs: options.remote ? {} : { 'pdf-processing': PDF, minimal: MINIMAL, 'crud-page': CRUD, broken: BROKEN },
    manifests: {
      [PDF]: manifest({ name: 'pdf-processing', description: 'Extract PDFs.', license: 'Apache-2.0', metadata: [{ key: 'author', value: 'example-org' }, { key: 'version', value: '1.0' }], allowedTools: ['Bash(git:*)', 'Read'], bodyLine: 9 }),
      [MINIMAL]: manifest({ name: 'minimal', description: 'Only the basics.', bodyLine: 4 }),
      [CRUD]: manifest({ name: 'other-name', bodyLine: 4, issues: [issue('name_mismatch'), issue('description_missing')] }),
      [CRUD_FIXED]: manifest({ name: 'crud-page', description: 'Builds CRUD pages.', bodyLine: 4 }),
      [BROKEN]: manifest({ issues: [issue('yaml_invalid')] }),
    },
  });
}

/** A remote host whose Codex skills store holds one document; records every call. */

async function openSkills(page: Page) {
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.getByRole('tab', { name: 'Skill', exact: true }).click();
  return page.getByRole('navigation', { name: 'Skill 列表' });
}

test('Skill reading view shows specification fields once, with allowed-tools marked experimental', async ({ page }) => {
  await mockSkills(page);
  const list = await openSkills(page);
  await list.getByRole('button', { name: /pdf-processing/ }).click();
  const preview = page.getByRole('region', { name: 'SKILL.md 预览' });
  await expect(preview.getByText('Extract PDFs.')).toBeVisible();
  const card = preview.getByLabel('SKILL.md 字段');
  await expect(card).toContainText('license');
  await expect(card).toContainText('Apache-2.0');
  await expect(card).toContainText('metadata.author');
  await expect(card).toContainText('example-org');
  await expect(card).toContainText('metadata.version');
  await expect(card).toContainText('1.0');
  const tools = preview.getByRole('list', { name: 'allowed-tools' });
  await expect(tools.getByRole('listitem')).toHaveText(['Bash(git:*)', 'Read']);
  await expect(card.getByText('实验字段')).toBeVisible();
  await expect(preview.getByRole('heading', { name: 'PDF guide' })).toBeVisible();
  // Fields render once, in the manifest card, not again as body properties.
  await expect(preview.getByText('Apache-2.0')).toHaveCount(1);
  await expect(preview.getByLabel('SKILL.md 字段')).toHaveCount(1);
  await expect(preview.getByLabel('规范提示')).toHaveCount(0);

  await list.getByRole('button', { name: /minimal/ }).click();
  const minimal = page.getByRole('region', { name: 'SKILL.md 预览' });
  await expect(minimal.getByRole('heading', { name: 'Minimal body' })).toBeVisible();
  await expect(minimal.getByText('license')).toHaveCount(0);
  await expect(minimal.getByText(/^metadata/)).toHaveCount(0);
  await expect(minimal.getByRole('list', { name: 'allowed-tools' })).toHaveCount(0);
  await expect(minimal.getByLabel('附带文件', { exact: true })).toHaveCount(0);
});

test('bundled files are listed by folder and open read-only in the reader', async ({ page }) => {
  await mockSkills(page);
  const list = await openSkills(page);
  await list.getByRole('button', { name: /pdf-processing/ }).click();
  const skill = page.getByRole('region', { name: 'SKILL.md 预览' });
  const files = skill.getByLabel('附带文件', { exact: true });
  await expect(files.getByRole('group', { name: 'scripts/' }).getByRole('button', { name: 'scripts/extract.py' })).toContainText('extract.py');
  await expect(files.getByRole('group', { name: 'references/' }).getByRole('button', { name: 'references/REFERENCE.md' })).toBeVisible();
  await expect(files.getByRole('group', { name: 'assets/' }).getByRole('button', { name: 'assets/logo.png' })).toBeVisible();
  await expect(files.getByRole('group', { name: 'Skill 目录' }).getByRole('button', { name: 'notes.txt' })).toBeVisible();
  await expect(files.getByRole('group', { name: 'references/' })).toContainText('符号链接不读取');
  await expect(files.getByRole('button', { name: /escape\.md/ })).toHaveCount(0);
  await expect(files).not.toContainText('清单不完整');
  // A shared file outside the skill that SKILL.md links to is listed too.
  await expect(skill.getByLabel('本文引用的共享文件').getByRole('button', { name: '../_shared/core.md' })).toBeVisible();

  await files.getByRole('button', { name: 'scripts/extract.py' }).click();
  const trail = page.getByRole('navigation', { name: 'Skill 文件导航' });
  await expect(trail).toContainText('scripts/extract.py');
  const script = page.getByRole('textbox', { name: '引用文件：scripts/extract.py' });
  await expect(script).toContainText("print('hi')");
  await expect(script).toHaveAttribute('aria-readonly', 'true');
  await expect(page.getByRole('article').getByRole('button', { name: '保存' })).toHaveCount(0);
  await trail.getByRole('button', { name: '返回' }).click();
  await expect(trail).toHaveCount(0);
  await files.getByRole('button', { name: 'assets/logo.png' }).click();
  await expect(page.getByRole('region', { name: '引用文件：assets/logo.png' })).toContainText('7 B · 二进制文件，不显示内容');
  await trail.getByRole('button', { name: 'SKILL.md' }).click();
  await expect(skill).toBeVisible();

  await list.getByRole('button', { name: /crud-page/ }).click();
  await expect(page.getByRole('region', { name: 'SKILL.md 预览' }).getByLabel('附带文件', { exact: true })).toContainText('清单不完整');
});

