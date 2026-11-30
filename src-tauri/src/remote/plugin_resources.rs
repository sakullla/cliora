use super::{
    agent_call, bundle_slice, join_remote_path, operations, read_cache, scanned_slice,
    valid_remote_path, BundleReadResponse, RemoteError, RemoteOs, RemoteTarget,
};
use crate::adapters::{CliAdapter, RemotePathAnchor};
use crate::native::adapter::Scope;
use crate::resources::{
    agents::{self, AgentEntry},
    plugins::{PluginEntry, PluginResource, PluginTarget},
    skill_manifest,
};
use serde::Serialize;
use serde_json::{json, Value};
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
        ..Inventory::default()
    };
    drop(binary);
    drop(documents);
    if inventory.plugins.len() > 128 {
        return Err(RemoteError::Storage("远程插件索引超过 128 条".into()));
    }
    let agent_adapter = cli.agents();
    let mut seen_skills = HashSet::new();
    for (batch, entries) in inventory.plugins.chunks_mut(32).enumerate() {
        let mut manifests = Vec::new();
        let mut scans = Vec::new();
        for (index, plugin) in entries.iter_mut().enumerate() {
            plugin.read_only = true;
            let Some(root) = plugin.root.as_deref() else { continue; };
            if !valid_remote_path(root, 4096) || root.starts_with('$') {
                plugin.root = None;
                continue;
            }
            if let Some(manifest) = layout.manifest {
                manifests.push(json!({
                    "key": index.to_string(), "path": join_remote_path(root, manifest),
                    "maxBytes": 256 * 1024, "rejectSymlink": true,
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
            continue;
        }
        let (bundle, binary) = read_bundle(target, &manifests, &scans)?;
        if layout.manifest.is_some() {
            for (index, plugin) in entries.iter_mut().enumerate().filter(|(_, plugin)| plugin.root.is_some()) {
                let text = bundle_text(&bundle, &binary, &index.to_string())
                    .map_err(|error| error.to_string())
                    .and_then(|text| text.ok_or_else(|| "缺少 plugin.json 清单".to_owned()));
                adapter.apply_remote_manifest(plugin, text);
            }
        }
        for scan in bundle.scans {
            let (index, kind) = scan.key.split_once(':').ok_or_else(invalid_response)?;
            let index = index.parse::<usize>().map_err(|_| invalid_response())?;
            let plugin = entries.get_mut(index).ok_or_else(invalid_response)?;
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
