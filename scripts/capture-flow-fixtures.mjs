/**
 * Synthetic IPC for the flows of the side panel (distilling, remote Skills, memory copies, MCP probes).
 * Install it after `mock` of capture-ui-mock.mjs and the prompt bridge. `window.__flow` steers a run:
 * `hold` keeps a command open until `release(command)`, `fail` rejects it, and `log` lists the calls.
 */
export function installFlowFixture() {
  const host = window;
  const { invoke } = host.__TAURI_INTERNALS__;
  const waiting = [];
  const flow = host.__flow = {
    log: [], hold: {}, fail: {}, memories: {
      codex: { 'release-ritual': '# Release ritual\n\nTag after the main branch is green.\n' },
      claude_code: { 'release-ritual': '# Release ritual\n\nTag before the build.\ntoken: canary-current\n' },
    },
    packages: [
      { id: 'skill-1', name: 'code-review', description: '检查变更中的正确性与边界条件', digest: 'review-1', fileCount: 3 },
      { id: 'skill-2', name: 'release-notes', description: '整理发布说明', digest: 'notes-1', fileCount: 1 },
      { id: 'skill-3', name: 'pdf-tools', description: '提取 PDF 文本', digest: 'pdf-1', fileCount: 2 },
    ].map(item => ({ ...item, compatibility: null, source: `org/${item.name}`, updatedAt: 1790758800, inLibrary: true, issues: [], sourceKind: 'github', upstreamRepo: `org/${item.name}`, upstreamRef: 'main', upstreamSubpath: null })),
    upstream: { 'skill-1': 'review-2', 'skill-2': 'notes-1' },
    remote: { 'code-review': 'review-2', 'api-guide': 'guide-1', 'table-tools': 'table-1' },
    mcp: ['docs', 'issues', 'search'].map((name, index) => ({ name, transport: index === 1 ? 'http' : 'stdio', command: index === 1 ? '' : 'npx', args: index === 1 ? [] : ['-y', `${name}-server`], cwd: '', url: index === 1 ? 'https://mcp.example.test/issues' : '', env: {}, headers: {}, enabled: index !== 2, inLibrary: false, protectedValues: false })),
    release(command) { for (const item of waiting.splice(0)) if (!command || item.command === command) item.go(); else waiting.push(item); },
    waiting: command => waiting.filter(item => item.command === command).length,
    count: command => flow.log.filter(item => item.command === command).length,
  };
  // The page mock has no store for prompts, so a saved one would be lost.
  if (host.__promptFixture) host.__promptFixture.documents ??= { local: [{ id: 'prompt-1', title: '代码审查', body: '检查变更是否正确。', scope: { kind: 'global' }, tags: ['开发'], version: 1, updatedAt: 1790758800, legacyProjectId: null }] };
  const text = (name, version) => `---\nname: ${name}\ndescription: Synthetic ${name}\n---\n# ${name}\n\nVersion ${version}\n`;
  const manifest = name => ({ name, description: `Synthetic ${name}`, license: 'MIT', compatibility: null, metadata: [], allowedTools: [], extra: [], bodyLine: 5, issues: name === 'api-guide' ? ['name_mismatch'] : [] });
  const preview = (name, digest) => {
    const existing = flow.packages.find(item => item.name === name);
    return {
      name, source: 'org/skills', digest, fileCount: 2, compatibility: null, manifest: manifest(name), existingDigest: existing?.digest ?? null, changedFiles: ['SKILL.md', 'assets/logo.png'],
      changes: [
        { path: 'SKILL.md', before: existing ? text(name, existing.digest) : null, after: text(name, digest), beforeSize: existing ? 90 : null, afterSize: 92, beforeDigest: existing ? 'a'.repeat(64) : null, afterDigest: 'b'.repeat(64) },
        { path: 'assets/logo.png', before: null, after: null, beforeSize: null, afterSize: 2048, beforeDigest: null, afterDigest: 'c'.repeat(64) },
      ],
    };
  };
  const store = (name, digest) => {
    let pkg = flow.packages.find(item => item.name === name);
    if (pkg) Object.assign(pkg, { digest });
    else flow.packages.push(pkg = { ...flow.packages[0], id: `added-${name}`, name, description: `Synthetic ${name}`, digest });
    return { ...pkg };
  };
  // Same rule as the native side: a digest that is no longer the approved one refuses the write.
  const importOne = (subpath, expectedNew, expectedExisting) => {
    const name = subpath.split('/').pop();
    if (flow.fail[`import:${name}`]) throw { message: flow.fail[`import:${name}`] };
    const existing = flow.packages.find(item => item.name === name)?.digest ?? null;
    if (flow.remote[name] !== expectedNew || existing !== expectedExisting) throw { message: 'Skills 来源或同名包在预览后变化，请重新比较' };
    return store(name, expectedNew);
  };
  const directory = toolId => `/Users/dev/.${toolId}/memory`;
  const target = toolId => ({ toolId, scope: 'global', projectPath: null, storeDirectory: directory(toolId) });
  const entry = (toolId, id) => ({ id, path: `${directory(toolId)}/${id}.md`, enabled: true, fingerprint: `fp-${id}`, sourceLabel: '全局', target: target(toolId), inUse: true, detail: '' });
  const document = (toolId, id) => ({ ...entry(toolId, id), text: flow.memories[toolId][id] });
  const operations = ['list', 'open', 'create', 'edit', 'delete'];
  host.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    flow.log.push({ command, args: structuredClone(args) });
    if (flow.hold[command]) await new Promise(go => waiting.push({ command, go }));
    if (flow.fail[command]) throw { message: flow.fail[command] };
    if (command === 'list_cli_adapters') {
      const value = await invoke(command, args);
      return { ...value, registered: value.registered.map(item => ({ ...item, management: { ...item.management,
        ...(flow.memories[item.id] ? { memory: { scope: { global: true, project: true }, targets: ['project'], operations } }
          : item.id === 'grok' ? { memory: { scope: { global: true, project: false }, targets: [], operations: ['list', 'open'], limitation: '只读存储，不能新建' } } : { memoryReason: '没有可管理的本机记忆文件' }) } })) };
    }
    if (command === 'list_all_memories') {
      const entries = Object.keys(flow.memories[args.toolId] ?? {}).map(id => entry(args.toolId, id));
      return { toolId: args.toolId, entries, failedSources: [], stores: [{ label: '全局', directory: directory(args.toolId), target: target(args.toolId), inUse: true, detail: '', entryCount: entries.length }], switchShared: false };
    }
    if (command === 'read_memories') return args.requests.map(({ target: at, id }) => ({ document: document(at.toolId, id), error: null }));
    if (command === 'read_memory') {
      const known = flow.memories[args.target.toolId]?.[args.id] !== undefined;
      if (!known && args.missingOk) return null;
      if (!known) throw { message: '记忆不存在' };
      return document(args.target.toolId, args.id);
    }
    if (command === 'save_memory') {
      const { target: at, id, text: body, baseline, expectedExists } = args.request;
      const current = flow.memories[at.toolId][id];
      if ((current !== undefined) !== !!expectedExists || current !== undefined && current !== baseline) throw { message: '记忆已被外部修改，请重新核对差异后重试' };
      flow.memories[at.toolId][id] = body;
      return document(at.toolId, id);
    }
    if (command === 'list_skill_packages') return structuredClone(flow.packages);
    if (command === 'preview_skill_draft') {
      const existing = flow.packages.find(item => item.name === args.name);
      const file = (path, before, after) => ({ path, before, after, beforeSize: before === null && path === 'SKILL.md' ? null : 90, afterSize: after === null ? null : 90, beforeDigest: null, afterDigest: null });
      return {
        name: args.name, source: `draft:${args.name}`, digest: 'draft', fileCount: 1, compatibility: null, manifest: manifest(args.name), existingDigest: existing?.digest ?? null, changedFiles: [],
        changes: [file('SKILL.md', existing ? text(args.name, existing.digest) : null, args.content), ...(existing ? ['references/checklist.md', 'scripts/run.sh'].map(path => file(path, null, null)) : [])],
      };
    }
    if (command === 'save_skill_draft') {
      const existing = flow.packages.find(item => item.name === args.name);
      if (existing && existing.digest !== args.expectedExisting) throw { message: '已有同名 Skills 包且内容不同；请比较变更文件后明确更新' };
      return store(args.name, `draft-${flow.count(command)}`);
    }
    if (command === 'inspect_github_skills') return { repo: 'org/skills', gitRef: 'main', skills: Object.keys(flow.remote).map(name => ({ name, subpath: `skills/${name}`, description: `Synthetic ${name}`, fileCount: 2, issues: [] })) };
    if (command === 'preview_github_selection') {
      const broken = args.subpaths.find(path => flow.fail[`preview:${path.split('/').pop()}`]);
      if (broken) throw { message: `${broken} 无法读取` };
      return args.subpaths.map(path => preview(path.split('/').pop(), flow.remote[path.split('/').pop()]));
    }
    if (command === 'preview_github_skill') {
      const name = args.subpath.split('/').pop();
      if (flow.fail[`preview:${name}`]) throw { message: flow.fail[`preview:${name}`] };
      return preview(name, flow.remote[name]);
    }
    if (command === 'import_github_selection') return args.selections.map(item => {
      try { return { package: importOne(item.subpath, item.expectedNew, item.expectedExisting), error: null }; } catch (error) { return { package: null, error: error.message }; }
    });
    if (command === 'import_github_skill') return importOne(args.subpath, args.expectedNew, args.expectedExisting);
    if (command === 'check_skill_updates') {
      const pkg = flow.packages.find(item => item.id === args.packageId);
      const base = { packageId: pkg.id, name: pkg.name, currentDigest: pkg.digest, upstreamDigest: null, preview: null, error: null, checkedAt: 1790758800 };
      const next = flow.upstream[pkg.id];
      if (!next) return { ...base, status: 'error', error: '上游仓库暂时无法访问' };
      if (next === pkg.digest) return { ...base, status: 'up_to_date', upstreamDigest: next };
      return { ...base, status: 'update_available', upstreamDigest: next, preview: preview(pkg.name, next) };
    }
    if (command === 'apply_skill_update') {
      const pkg = flow.packages.find(item => item.id === args.packageId);
      if (flow.upstream[pkg.id] !== args.expectedNew || pkg.digest !== args.expectedExisting) throw { message: 'Skills 来源或同名包在预览后变化，请重新比较' };
      return store(pkg.name, args.expectedNew);
    }
    if (command === 'list_native_mcp') return { issues: [], entries: structuredClone(flow.mcp) };
    if (command === 'list_mcp_definitions' || command === 'list_mcp_placements') return [];
    if (command === 'probe_mcp_server') {
      const { name } = args.target;
      const failed = flow.fail[`probe:${name}`];
      return { ok: !failed, serverName: name, latencyMs: 24, transport: name === 'issues' ? 'http' : 'stdio', tools: failed ? [] : [{ name: `${name}_lookup`, description: 'Synthetic tool', parameters: ['query'], schemaBytes: 60 }], estimatedContextTokens: 32, estimatedContextIsApproximate: true, errorCategory: failed ? 'connection_failed' : null, error: failed ?? null, stderrExcerpt: null, checkedAt: 1790758800 };
    }
    return invoke(command, args);
  };
}
