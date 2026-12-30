import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTemplate, fileName, humanize, memoryPreview, parseMemory, storeLabelParts } from '../../src/features/memory/memoryDocument.ts';
import { memoryLinks } from '../../src/features/memory/memoryLinks.ts';

test("memoryDocument and memoryLinks parsing and normalization", () => {
  // parseMemory extracts frontmatter title, type, description, nested metadata, and strips leading heading from displayBody
  (() => {
  const withFrontmatter = [
    '---',
    'name: "Release Checklist"',
    'description: Verify gates before tagging',
    'metadata:',
    '  type: Playbook',
    '  modified: 2026-12-01T10:00:00Z',
    '---',
    '',
    'Run unit tests and verify release artifacts.',
  ].join('\n');

  const parsed = parseMemory('release_checklist', withFrontmatter);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.title, 'Release Checklist');
  assert.equal(parsed.description, 'Verify gates before tagging');
  assert.equal(parsed.type, 'playbook');
  assert.equal(parsed.modified, '2026-12-01T10:00:00Z');
  assert.equal(parsed.excerpt, 'Run unit tests and verify release artifacts.');

  const headingOnly = '# Deployment Notes\n\n> Keep rollbacks reversible.';
  const headingParsed = parseMemory('deployment_notes', headingOnly);
  assert.equal(headingParsed.hasFrontmatter, false);
  assert.equal(headingParsed.title, 'Deployment Notes');
  assert.equal(headingParsed.displayBody, '> Keep rollbacks reversible.');
  assert.equal(headingParsed.excerpt, 'Keep rollbacks reversible.');
  })();

  // humanize, fileName, storeLabelParts, and createTemplate format memory identifiers cleanly
  (() => {
  assert.equal(humanize('project_sample_playback'), 'Project sample playback');
  assert.equal(humanize('kebab-case-note'), 'Kebab case note');
  assert.equal(humanize('中文标题'), '中文标题');
  assert.equal(fileName('C:\\repo\\.claude\\memory\\note.md'), 'note.md');
  assert.deepEqual(storeLabelParts('/srv/project/cliora'), { name: 'cliora', path: '/srv/project/cliora' });
  assert.deepEqual(storeLabelParts('全局'), { name: '全局', path: '' });
  assert.match(createTemplate('alpha'), /^---\nname: alpha\ndescription: \n---\n\n$/);
  })();

  // memoryLinks resolves id and frontmatter name aliases with same-store preference and normalization
  (() => {
  const rows = [
    { store: 'global', entry: { id: 'release_notes' }, parsed: { properties: [{ key: 'name', value: 'Release Guide' }] } },
    { store: 'project-a', entry: { id: 'release_notes' }, parsed: { properties: [{ key: 'name', value: 'Project Release' }] } },
    { store: 'project-b', entry: { id: 'architecture-overview' }, parsed: null },
  ];
  const resolve = memoryLinks(rows);

  // Same-store match takes precedence over earlier stores.
  assert.equal(resolve('release-notes.md', 'project-a')?.store, 'project-a');
  assert.equal(resolve('release_notes', 'global')?.store, 'global');
  // Fallback to first matching store when the current store does not contain the alias.
  assert.equal(resolve('Release Guide', 'project-b')?.store, 'global');
  assert.equal(resolve('architecture_overview', 'global')?.store, 'project-b');
  assert.equal(resolve('nonexistent', 'global'), null);
  })();
});

test('memory search previews a matching passage without exposing unrelated metadata', () => {
  const body = 'other text '.repeat(50) + '🌙'.repeat(10) + ' Partially Deployed\nnext steps ' + 'a'.repeat(100);
  const parsed = parseMemory('release_id', '---\nname: Deploy\ndescription: Notes\nprivate: omit\n---\n' + body);
  const preview = needle => memoryPreview(parsed, needle, 'release_id', 'Dev box');
  assert.equal(preview(''), 'Notes');
  assert.equal(preview('deploy'), 'Notes');
  assert.equal(preview('omit'), 'Notes');
  assert.equal(preview('release'), 'release_id');
  assert.equal(preview('dev box'), 'Dev box');
  assert.match(preview('partially'), /^…🌙+ Partially Deployed next steps a+…$/u);
});
