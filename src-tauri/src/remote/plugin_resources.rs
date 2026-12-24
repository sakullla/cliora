use super::{
    agent_call, bundle_slice, join_remote_path, operations, read_cache, scanned_slice,
    valid_remote_project_path, BundleReadResponse, RemoteError, RemoteOs, RemoteTarget,
};
use crate::adapters::{CliAdapter, RemotePathAnchor};
use crate::native::adapter::Scope;
use crate::resources::{
    agents::{self, AgentEntry},
    plugin_contents::{self, PluginContents, PluginFile, PluginItem},
    plugins::{PluginEntry, PluginRequest, PluginResource, PluginResult, PluginSnapshot, PluginTarget},
    skill_manifest,
};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Arc;

/// The three resource views share one bounded inventory of the native package files.
#[derive(Default, Serialize)]
pub(super) struct Inventory {
    pub plugins: Vec<PluginEntry>,
    pub skills: Vec<Value>,
    pub skill_documents: BTreeMap<String, String>,
    pub agents: Vec<AgentEntry>,
    contents: Vec<PluginContents>,
    file_digests: BTreeMap<String, String>,
    baseline: String,
}

pub(crate) fn inspect(
    target: &RemoteTarget,
    scope: &PluginTarget,
    id: &str,
    install_scope: &str,
    path: Option<&str>,
) -> Result<Value, RemoteError> {
    let cli = crate::adapters::Registry::builtins().get(&scope.tool_id).ok_or_else(invalid_response)?;
    let project = match scope.scope {
        Scope::Global if scope.project_path.is_none() => None,
        Scope::Project => Some(scope.project_path.as_deref().filter(|path| super::valid_remote_project_path(path)).ok_or(RemoteError::InvalidPath)?),
        _ => return Err(RemoteError::InvalidPath),
    };
    let inventory = load(target, cli, super::target_os(target)?, project)?;
    let mut matches = inventory.plugins.iter().zip(&inventory.contents)
        .filter(|(entry, _)| entry.id == id && entry.scope == install_scope);
    let (_, contents) = matches.next().filter(|_| matches.next().is_none())
        .ok_or_else(|| RemoteError::Storage("远端插件已移除或无法唯一定位，请重新扫描".into()))?;
    let Some(path) = path else { return Ok(json!(contents)); };
    let item = contents.items.iter().find(|item| item.path == path).ok_or(RemoteError::InvalidPath)?;
    let (bundle, binary) = read_bundle(target, &[json!({
        "key": "item", "path": item.path, "maxBytes": 256 * 1024, "rejectSymlink": true,
    })], &[])?;
    let file = bundle.files.first().ok_or_else(invalid_response)?;
    if inventory.file_digests.get(path) != Some(&file.sha256) {
        return Err(RemoteError::Storage("远端插件文件已变化，请重新扫描".into()));
    }
    let content = bundle_text(&bundle, &binary, "item")?.ok_or(RemoteError::InvalidPath)?;
    Ok(json!(PluginFile { path: item.path.clone(), content: content.into(), format: item.format.clone(), truncated: false, editable: false }))
}

pub(super) fn snapshot(
    target: &RemoteTarget,
    cli: &'static dyn CliAdapter,
    os: RemoteOs,
    project: Option<&str>,
    fresh: bool,
) -> Result<PluginSnapshot, RemoteError> {
    let inventory = if fresh { Arc::new(load_uncached(target, cli, os, project.map(str::to_owned))?) }
        else { load(target, cli, os, project)? };
    let adapter = cli.plugins().ok_or_else(invalid_response)?;
    let mut capability = adapter.capability();
    if !adapter.remote_lifecycle() || (project.is_some() && !capability.project) {
        capability.actions.clear();
    }
    Ok(PluginSnapshot {
        target: super::resource_target(cli.id(), project), capability, entries: inventory.plugins.clone(),
        baseline: inventory.baseline.clone(), detail: "来自当前主机的原生插件索引".into(), doctor: None,
    })
}

pub(crate) fn operate(target: &RemoteTarget, request: &PluginRequest) -> Result<PluginResult, RemoteError> {
    let error = |message: &str| RemoteError::Storage(message.to_owned());
    let cli = crate::adapters::Registry::builtins().get(&request.target.tool_id)
        .ok_or_else(|| error("此 CLI 未注册"))?;
    let adapter = cli.plugins().filter(|adapter| adapter.remote_lifecycle()).ok_or_else(|| error("此 CLI 未提供远端插件管理"))?;
    let project = match request.target.scope {
        Scope::Global if request.target.project_path.is_none() => None,
        Scope::Global => return Err(RemoteError::InvalidPath),
        Scope::Project => Some(request.target.project_path.as_deref()
            .filter(|path| super::valid_remote_project_path(path)).ok_or(RemoteError::InvalidPath)?),
    };
    if request.target.context_id.is_some() || request.baseline.is_empty() {
        return Err(error("请重新扫描远端插件"));
    }
    let args = crate::adapters::plugins::command_args(cli.id(), &request.action, &request.source, project.is_some())
        .map_err(RemoteError::Storage)?;
    if matches!(request.action.as_str(), "install" | "update") && !request.trusted {
        return Err(error("请先确认信任插件来源"));
    }
    let _operation = crate::resources::plugins::operation_lock().map_err(RemoteError::Storage)?;
    let preflight = || {
        let host = super::agent_welcome(target)?;
        let os = RemoteOs::from_agent_os(&host.os);
        let program = cli.remote_command(os);
        let version = super::exec_owned_program(target, program, &["--version"])?;
        let supported = crate::adapters::remote_version_from_output(cli, os, program, &version.stdout)
            .is_some_and(|version| adapter.version_policy().accepts(&version));
        if !supported { return Err(error("远端 CLI 版本不支持此插件操作")); }
        Ok((host, os, snapshot(target, cli, os, project, true)?))
    };
    let (host, os, before) = if let Some(context) = operations::current() {
        operations::scoped(context.read_child(context.remaining()), preflight)?
    } else {
        preflight()?
    };
    if before.baseline != request.baseline || !before.capability.actions.contains(&request.action.as_str()) {
        return Err(error("远端插件状态已变化或操作不可用，请重新扫描"));
    }
    let mut matches = before.entries.iter().filter(|entry| entry.id == request.source);
    let entry = matches.next();
    if entry.is_some_and(|entry| entry.read_only) || matches.next().is_some() || (request.action != "install" && entry.is_none()) {
        return Err(error("此插件只读、已移除或无法唯一定位"));
    }
    adapter.validate_operation(request, entry).map_err(RemoteError::Storage)?;
    let response = agent_call(target, "cli.exec_owned", &json!({
        "program": cli.remote_command(os), "args": args, "cwd": project.unwrap_or("$HOME"), "useUserPath": true,
        "env": adapter.remote_lifecycle_environment(&host.home),
    }), &[]);
    read_cache::invalidate_domains(&target.id, &[
        read_cache::CacheDomain::resources(cli.id(), "plugins"),
        read_cache::CacheDomain::resources(cli.id(), "skills"),
        read_cache::CacheDomain::resources(cli.id(), "agents"),
    ]);
    let result = super::decode_exec_owned(target, response?)?;
    let completed = result.exit_code == 0;
    let detail = if completed { "远端插件操作已完成".into() }
        else { result.stderr.lines().next().filter(|line| !line.trim().is_empty()).map_or_else(
            || format!("远端插件命令退出码 {}，请重新扫描", result.exit_code),
            |line| line.chars().take(300).collect()) };
    Ok(PluginResult { status: if completed { "native_command_completed" } else { "failed_possible_side_effects" }.into(),
        detail, transaction_id: None, snapshot: snapshot(target, cli, os, project, true).ok() })
}

pub(super) fn load(
    target: &RemoteTarget,
    cli: &'static dyn CliAdapter,
    os: RemoteOs,
    project: Option<&str>,
) -> Result<Arc<Inventory>, RemoteError> {
    let owned = target.clone();
    let project = project.map(str::to_owned);
    let key = format!("plugin-inventory:{:?}", (cli.id(), &project));
    let domains = ["plugins", "skills", "agents"]
        .into_iter()
        .map(|kind| read_cache::CacheDomain::resources(cli.id(), kind))
        .chain(std::iter::once(read_cache::CacheDomain::tool_store(cli.id())))
        .collect();
    read_cache::read_shared_in_domains(target, domains, &key, false, move || {
        load_uncached(&owned, cli, os, project)
    })
}

fn load_uncached(
    target: &RemoteTarget,
    cli: &dyn CliAdapter,
    os: RemoteOs,
    project: Option<String>,
) -> Result<Inventory, RemoteError> {
    let Some(adapter) = cli.plugins() else { return Ok(Inventory::default()); };
    let Some(layout) = adapter.remote_inventory() else { return Ok(Inventory::default()); };
    if project.is_some() && !adapter.capability().project {
        return Ok(Inventory::default());
    }
    let plugin_target = PluginTarget {
        tool_id: cli.id().to_owned(),
        scope: if project.is_some() { Scope::Project } else { Scope::Global },
        project_path: project.clone(),
        context_id: None,
    };
    let paths = layout.global_files.iter().map(|path| RemotePathAnchor::Home.join(path))
        .chain(project.iter().flat_map(|root| {
            layout.project_files.iter().map(move |path| join_remote_path(root, path))
        }));
    let files = paths.enumerate().map(|(index, path)| {
        json!({"key": index.to_string(), "path": path, "rejectSymlink": true, "maxBytes": 2 * 1024 * 1024})
    }).collect::<Vec<_>>();
    let scans = layout.directory.map(|path| {
        json!({"key": "packages", "root": RemotePathAnchor::Home.join(path), "mode": "directories", "maxEntries": 128})
    }).into_iter().collect::<Vec<_>>();
    let (bundle, binary) = read_bundle(target, &files, &scans)?;
    let documents = (0..files.len()).map(|index| {
        bundle_text(&bundle, &binary, &index.to_string()).map(|text| text.unwrap_or_default().to_owned())
    }).collect::<Result<Vec<_>, _>>()?;
    let directories = bundle.scans.first().map_or(&[][..], |scan| scan.directories.as_slice());
    let mut inventory = Inventory {
        plugins: adapter.parse_remote_inventory(&plugin_target, os, &documents, directories)
            .map_err(RemoteError::Storage)?,
        baseline: crate::hex_lower(&Sha256::digest(serde_json::to_vec(&(
            &target.id, target.updated_at, &plugin_target, &documents, directories,
        )).map_err(|_| invalid_response())?)),
        ..Inventory::default()
    };
    drop(binary);
    drop(documents);
    if inventory.plugins.len() > 128 {
        return Err(RemoteError::Storage("远程插件索引超过 128 条".into()));
    }
    let agent_adapter = cli.agents();
    let mut seen_skills = HashSet::new();
    let mut unique = HashSet::new();
    let mut duplicates = HashSet::new();
    for entry in &inventory.plugins {
        if !unique.insert(&entry.id) {
            duplicates.insert(entry.id.clone());
        }
    }
    for (batch, entries) in inventory.plugins.chunks_mut(32).enumerate() {
        let mut manifests = Vec::new();
        let mut scans = Vec::new();
        let mut details = Vec::with_capacity(entries.len());
        for (index, plugin) in entries.iter_mut().enumerate() {
            plugin.read_only |= !adapter.remote_lifecycle() || duplicates.contains(&plugin.id);
            if plugin.root.as_deref().is_some_and(|root| !valid_remote_project_path(root)) {
                plugin.root = None;
            }
            details.push(PluginContents {
                plugin_id: plugin.id.clone(), root: plugin.root.clone(), manifest: Default::default(),
                items: Vec::new(), truncated: false,
            });
            let Some(root) = plugin.root.as_deref() else { continue; };
            for (kind, file) in [("manifest", layout.manifest), ("hooks", adapter.remote_bundled_hooks())] {
                let Some(file) = file else { continue; };
                let Some((dir, _)) = file.rsplit_once('/') else {
                    manifests.push(json!({
                        "key": index.to_string(), "path": join_remote_path(root, file),
                        "maxBytes": 256 * 1024, "rejectSymlink": true,
                    }));
                    continue;
                };
                scans.push(json!({
                    "key": format!("{index}:{kind}"), "root": join_remote_path(root, dir),
                    "mode": "glob_ext", "extension": "json", "recursive": false, "containWithin": root,
                    "maxEntries": 32, "maxFileBytes": 256 * 1024, "checkAncestors": false,
                }));
            }
            for &(kind, relative) in adapter.bundled_directories() {
                let (mode, extension, recursive) = match kind {
                    "agents" => {
                        let Some(agent) = agent_adapter else { continue; };
                        ("glob_ext", agent.extension(), agent.recursive())
                    }
                    "skills" => ("skill_md", "md", false),
                    _ => continue,
                };
                scans.push(json!({
                    "key": format!("{index}:{kind}"), "root": join_remote_path(root, relative),
                    "mode": mode, "extension": extension, "recursive": recursive,
                    "includeRootSkill": kind == "skills", "containWithin": root,
                    "maxEntries": 128, "maxFileBytes": 256 * 1024, "checkAncestors": false,
                }));
            }
        }
        if manifests.is_empty() && scans.is_empty() {
            inventory.contents.extend(details);
            continue;
        }
        let (bundle, binary) = read_bundle(target, &manifests, &scans)?;
        for file in &bundle.files {
            let index = file.key.parse::<usize>().map_err(|_| invalid_response())?;
            let text = bundle_text(&bundle, &binary, &file.key).map_err(|error| error.to_string())
                .and_then(|text| text.ok_or_else(|| "缺少 plugin.json 清单".to_owned()));
            if let Some(value) = text.as_ref().ok().and_then(|text| serde_json::from_str::<Value>(text).ok()).filter(Value::is_object) {
                details.get_mut(index).ok_or_else(invalid_response)?.manifest = plugin_contents::parse_manifest(&value, file.resolved_path.clone());
            }
            adapter.apply_remote_manifest(entries.get_mut(index).ok_or_else(invalid_response)?, text);
        }
        for scan in bundle.scans {
            let (index, kind) = scan.key.split_once(':').ok_or_else(invalid_response)?;
            let index = index.parse::<usize>().map_err(|_| invalid_response())?;
            let plugin = entries.get_mut(index).ok_or_else(invalid_response)?;
            let detail = details.get_mut(index).ok_or_else(invalid_response)?;
            if matches!(kind, "manifest" | "hooks") {
                let relative = if kind == "manifest" { layout.manifest } else { adapter.remote_bundled_hooks() }.ok_or_else(invalid_response)?;
                let name = relative.rsplit('/').next().ok_or_else(invalid_response)?;
                let file = scan.entries.iter().find(|entry| entry.resolved_path.rsplit(['/', '\\']).next() == Some(name));
                let document = file.map(|file| scanned_slice(file, &binary)).transpose()?;
                if kind == "manifest" {
                    let text = document.and_then(|bytes| std::str::from_utf8(bytes).ok());
                    adapter.apply_remote_manifest(plugin, text.ok_or_else(|| "缺少有效的 plugin.json 清单".into()));
                    if let (Some(file), Some(value)) = (file, text.and_then(|text| serde_json::from_str::<Value>(text).ok()).filter(Value::is_object)) {
                        detail.manifest = plugin_contents::parse_manifest(&value, file.resolved_path.clone());
                    }
                } else if let Some((file, bytes)) = file.zip(document) {
                    if let Ok(value) = serde_json::from_slice::<Value>(bytes) {
                        if let Some(items) = plugin_contents::hook_items(adapter, &value, &file.resolved_path) {
                            plugin.resources.push(PluginResource { kind: kind.into(), path: file.resolved_path.clone(), owner_id: plugin.id.clone() });
                            inventory.file_digests.insert(file.resolved_path.clone(), file.sha256.clone());
                            for item in items {
                                if !plugin_contents::push(&mut detail.items, &mut detail.truncated, item) { break; }
                            }
                        }
                    }
                }
                continue;
            }
            if scan.entries.is_empty() {
                continue;
            }
            plugin.resources.push(PluginResource {
                kind: kind.to_owned(),
                path: scan.root,
                owner_id: plugin.id.clone(),
            });
            let agents_root = scan.resolved_root.replace('\\', "/");
            for item in scan.entries {
                let content = std::str::from_utf8(scanned_slice(&item, &binary)?)
                    .map_err(|_| RemoteError::Storage("远程插件文件不是有效 UTF-8".into()))?;
                let path = item.resolved_path.replace('\\', "/");
                let item_path = Path::new(&path);
                let location = item.resolved_path.rsplit_once(['/', '\\']).map_or("", |(dir, _)| dir);
                let fallback = if kind == "skills" { item_path.parent().and_then(Path::file_name) } else { item_path.file_stem() };
                let (name, description) = plugin_contents::frontmatter(content);
                if plugin_contents::push(&mut detail.items, &mut detail.truncated, PluginItem {
                    kind: kind.into(), name: name.unwrap_or_else(|| fallback.and_then(|part| part.to_str()).unwrap_or_default().to_owned()),
                    description, path: item.resolved_path.clone(), location: if kind == "skills" { location.to_owned() } else { item.resolved_path.clone() },
                    format: if path.ends_with(".toml") { "toml" } else { "markdown" }.into(),
                }) {
                    inventory.file_digests.insert(item.resolved_path.clone(), item.sha256.clone());
                }
                match kind {
                    "skills" => {
                        let Some(name) = Path::new(&path).parent().and_then(Path::file_name).and_then(|name| name.to_str()) else { continue; };
                        let identity = if os == RemoteOs::Windows { path.to_lowercase() } else { path.clone() };
                        if name.starts_with('.') || !seen_skills.insert(identity) {
                            continue;
                        }
                        let manifest = skill_manifest::analyze(content, name);
                        inventory.skills.push(json!({
                            "name": name, "path": item.resolved_path, "state": "read_only", "digest": null, "packageId": null,
                            "detail": manifest.description,
                            "source": "plugin", "pluginName": plugin.name, "pluginEnabled": plugin.enabled,
                            "issues": manifest.issue_codes(),
                        }));
                        inventory.skill_documents.insert(item.resolved_path, content.to_owned());
                    }
                    "agents" => {
                        let Some(agent) = agent_adapter else { continue; };
                        let path = Path::new(&path);
                        let root = Path::new(&agents_root);
                        let fallback = agents::definition_fallback(agent, root, path);
                        let extension = agent.extension();
                        let mut entry = agents::entry(
                            &plugin_target.tool_id, path, if extension == "toml" { "toml" } else { "markdown" },
                            content.to_owned(), &fallback, plugin.enabled != Some(false), &format!("插件：{}", plugin.id),
                        );
                        entry.name = agent.plugin_identity(&plugin.id, root, path, &entry.name);
                        entry.path = item.resolved_path.clone();
                        entry.id = format!("plugin:{}:{}:{}", plugin.id, batch * 32 + index, item.resolved_path);
                        inventory.agents.push(entry);
                    }
                    _ => return Err(invalid_response()),
                }
            }
        }
        inventory.contents.extend(details);
    }
    Ok(inventory)
}

fn read_bundle(target: &RemoteTarget, files: &[Value], scans: &[Value]) -> Result<(BundleReadResponse, Vec<u8>), RemoteError> {
    if let Some(context) = operations::current() {
        context.check()?;
    }
    let response = agent_call(target, "fs.bundle_read", &json!({
        "maxTotalBytes": 16 * 1024 * 1024, "files": files, "scans": scans,
    }), &[])?;
    let bundle = serde_json::from_value(response.meta).map_err(|_| invalid_response())?;
    Ok((bundle, response.binary))
}

fn bundle_text<'a>(bundle: &BundleReadResponse, binary: &'a [u8], key: &str) -> Result<Option<&'a str>, RemoteError> {
    let entry = bundle.files.iter().find(|entry| entry.key == key).ok_or_else(invalid_response)?;
    bundle_slice(entry, binary)?.map(|bytes| {
        std::str::from_utf8(bytes).map_err(|_| RemoteError::Storage("远程插件文件不是有效 UTF-8".into()))
    }).transpose()
}

fn invalid_response() -> RemoteError {
    RemoteError::Storage("远程插件扫描响应无效".into())
}
