//! Resolve the same adapter-owned ACP entry on a remote SSH target for both
//! the installation probe (via persistent agent) and the POSIX stdio launch
//! (independent of the agent per R6). No local path enters the command.
use super::contract::extract_acp_semver;
use super::{AcpDependencyProbe, AcpEntry, AcpInstaller, CliAdapter, RemoteOs};
use crate::remote::{quote_command_arg as quote, with_remote_user_path, RemoteTarget};

fn parse_probe_lines(output: &str) -> std::collections::HashMap<&str, String> {
    let mut map = std::collections::HashMap::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if let Some((key, value)) = trimmed.split_once('=') {
            if matches!(key, "STATUS" | "PATH" | "MANAGED" | "VERSION" | "OBSOLETE_PATH") {
                map.insert(key, value.trim().to_owned());
            }
        }
    }
    map
}

impl AcpEntry {
    fn executable_for_os<'a>(&'a self, adapter: &'a dyn CliAdapter, os: RemoteOs) -> &'a str {
        if self.executable == adapter.command() {
            adapter.remote_command(os)
        } else {
            self.executable
        }
    }

    fn remote_lookup(&self, adapter: &dyn CliAdapter, os: RemoteOs) -> String {
        let mut setup = String::new();
        if matches!(self.dependency.and_then(|d| d.installer), Some(AcpInstaller::Npm)) {
            setup.push_str("export PATH=\"$HOME/.cliora/acp/bin:$PATH\"; ");
        }
        let executable = self.executable_for_os(adapter, os);
        setup.push_str(&format!("cliora_entry=$(command -v {} || :); ", quote(executable)));
        if let Some(old) = self.dependency.and_then(|d| d.obsolete_package) {
            setup.push_str(&format!(
                "case $(readlink \"$cliora_entry\" 2>/dev/null) in *{}*) cliora_entry='' ;; esac; ",
                quote(&format!("/{old}/"))
            ));
        }
        with_remote_user_path(&setup)
    }

    fn remote_posix_probe_script(&self, adapter: &dyn CliAdapter, os: RemoteOs) -> String {
        let executable = self.executable_for_os(adapter, os);
        let package = self.dependency.map(|d| d.name).unwrap_or("");
        let is_npm = matches!(self.dependency.and_then(|d| d.installer), Some(AcpInstaller::Npm));
        let mut script = String::new();
        if is_npm {
            script.push_str("export PATH=\"$HOME/.cliora/acp/bin:$PATH\"; ");
        }
        script.push_str(&format!("cliora_entry=$(command -v {} || :); ", quote(executable)));
        script.push_str("cliora_obsolete=''; ");
        if let Some(old) = self.dependency.and_then(|d| d.obsolete_package) {
            script.push_str(&format!(
                "cliora_link=$(readlink \"$cliora_entry\" 2>/dev/null || :); \
                case \"$cliora_link\" in *{}*) cliora_obsolete=\"$cliora_entry\"; cliora_entry='' ;; esac; ",
                quote(&format!("/{old}/"))
            ));
        }
        script.push_str(
            "if [ -n \"$cliora_entry\" ] && [ -x \"$cliora_entry\" ]; then \
               echo 'STATUS=installed'; \
               printf 'PATH=%s\\n' \"$cliora_entry\"; \
               case \"$cliora_entry\" in \"$HOME/.cliora/acp\"/*) cliora_managed=1 ;; *) cliora_managed=0 ;; esac; \
               printf 'MANAGED=%s\\n' \"$cliora_managed\"; \
               cliora_ver=''; ",
        );
        if is_npm && !package.is_empty() {
            script.push_str(&format!(
                "if [ \"$cliora_managed\" = '1' ] && [ -f \"$HOME/.cliora/acp/lib/node_modules/{pkg}/package.json\" ]; then \
                   cliora_ver=$(sed -n 's/.*\"version\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$HOME/.cliora/acp/lib/node_modules/{pkg}/package.json\" | head -n 1); \
                 fi; ",
                pkg = package
            ));
        }
        script.push_str(
            "  if [ -z \"$cliora_ver\" ]; then \
                 cliora_ver=$(\"$cliora_entry\" --version 2>&1 | head -n 1 || :); \
               fi; \
               printf 'VERSION=%s\\n' \"$cliora_ver\"; \
             elif [ -n \"$cliora_obsolete\" ]; then \
               echo 'STATUS=obsolete'; \
               printf 'OBSOLETE_PATH=%s\\n' \"$cliora_obsolete\"; \
               case \"$cliora_obsolete\" in \"$HOME/.cliora/acp\"/*) echo 'MANAGED=1' ;; *) echo 'MANAGED=0' ;; esac; \
             else \
               echo 'STATUS=missing'; \
             fi",
        );
        with_remote_user_path(&script)
    }

    fn remote_windows_probe_script(&self, adapter: &dyn CliAdapter, os: RemoteOs) -> String {
        let executable = self.executable_for_os(adapter, os).replace('\'', "''");
        let package = self.dependency.map(|d| d.name).unwrap_or("").replace('\'', "''");
        let obsolete = self.dependency.and_then(|d| d.obsolete_package).unwrap_or("").replace('\'', "''");
        let is_npm = matches!(self.dependency.and_then(|d| d.installer), Some(AcpInstaller::Npm));
        format!(
            "$prefix = Join-Path $env:USERPROFILE '.cliora\\acp'; \
             if ({is_npm_ps}) {{ $env:PATH = \"$prefix;$prefix\\node_modules\\.bin;$env:PATH\" }}; \
             $cmd = Get-Command '{executable}' -ErrorAction SilentlyContinue | Select-Object -First 1; \
             $found = if ($cmd) {{ $cmd.Source }} else {{ '' }}; \
             $obsoletePkg = '{obsolete}'; \
             $isObsolete = $false; \
             if ($found -and $obsoletePkg) {{ \
               $norm = $found.Replace('\\', '/'); \
               if ($norm.Contains(\"/\" + $obsoletePkg + \"/\")) {{ $isObsolete = $true }} \
               elseif (($found -match '\\.(cmd|bat)$') -and (Test-Path $found)) {{ \
                 $raw = Get-Content -LiteralPath $found -Raw -ErrorAction SilentlyContinue; \
                 if ($raw -and $raw.Replace('\\', '/').Contains(\"/\" + $obsoletePkg + \"/\")) {{ $isObsolete = $true }} \
               }} \
             }}; \
             if ($found -and -not $isObsolete) {{ \
               Write-Output 'STATUS=installed'; \
               Write-Output ('PATH=' + $found); \
               $managed = $found.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase); \
               Write-Output ('MANAGED=' + $(if ($managed) {{ '1' }} else {{ '0' }})); \
               $ver = ''; \
               if ({is_npm_ps} -and $managed -and '{package}') {{ \
                 $pj = Join-Path $prefix ('node_modules\\{package}\\package.json'); \
                 if (Test-Path $pj) {{ try {{ $ver = (Get-Content -LiteralPath $pj -Raw | ConvertFrom-Json).version }} catch {{}} }} \
               }}; \
               if (-not $ver) {{ try {{ $ver = (& $found --version 2>&1 | Select-Object -First 1) }} catch {{}} }}; \
               Write-Output ('VERSION=' + $ver); \
             }} elseif ($found -and $isObsolete) {{ \
               Write-Output 'STATUS=obsolete'; \
               Write-Output ('OBSOLETE_PATH=' + $found); \
               $managed = $found.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase); \
               Write-Output ('MANAGED=' + $(if ($managed) {{ '1' }} else {{ '0' }})); \
             }} else {{ \
               Write-Output 'STATUS=missing'; \
             }}",
            is_npm_ps = if is_npm { "$true" } else { "$false" },
        )
    }

    pub(crate) fn parse_remote_probe_output(&self, stdout: &str) -> Result<AcpDependencyProbe, String> {
        let fields = parse_probe_lines(stdout);
        let package_name = self.dependency.map(|d| d.name).unwrap_or("").to_owned();
        let obsolete_decl = self.dependency.and_then(|d| d.obsolete_package).map(str::to_owned);
        let managed = fields.get("MANAGED").is_some_and(|v| v == "1");
        let version = fields
            .get("VERSION")
            .and_then(|raw| extract_acp_semver(raw));
        match fields.get("STATUS").map(String::as_str) {
            Some("installed") => Ok(AcpDependencyProbe {
                status: "installed",
                package_name,
                executable: self.executable.to_owned(),
                path: fields.get("PATH").filter(|p| !p.is_empty()).cloned(),
                version,
                managed,
                obsolete_package: obsolete_decl,
                obsolete_path: None,
                detail: None,
            }),
            Some("obsolete") => {
                let obsolete_path = fields.get("OBSOLETE_PATH").filter(|p| !p.is_empty()).cloned();
                let install = self.dependency.map(|d| d.install_hint).unwrap_or("");
                let old_name = obsolete_decl.clone().unwrap_or_default();
                Ok(AcpDependencyProbe {
                    status: "obsolete",
                    package_name,
                    executable: self.executable.to_owned(),
                    path: None,
                    version,
                    managed,
                    obsolete_package: obsolete_decl,
                    obsolete_path: obsolete_path.clone(),
                    detail: Some(format!(
                        "远程主机检测到已停用的旧包 {old_name}（{}），建议迁移替换为新桥接包（{install}）",
                        obsolete_path.as_deref().unwrap_or(self.executable)
                    )),
                })
            }
            Some("missing") => {
                let status = match self.dependency {
                    Some(dep) if dep.installer.is_none() => "manual",
                    _ => "missing",
                };
                Ok(AcpDependencyProbe {
                    status,
                    package_name,
                    executable: self.executable.to_owned(),
                    path: None,
                    version: None,
                    managed: false,
                    obsolete_package: obsolete_decl,
                    obsolete_path: None,
                    detail: self.dependency.map(|d| d.install_hint.to_owned()),
                })
            }
            _ => Err("无法判断远程 ACP 入口状态".into()),
        }
    }

    pub(crate) fn remote_probe(
        &self,
        adapter: &dyn CliAdapter,
        target: &RemoteTarget,
    ) -> Result<AcpDependencyProbe, String> {
        let os = crate::remote::target_os(target).map_err(|error| error.to_string())?;
        if os.is_windows() {
            let script = self.remote_windows_probe_script(adapter, os);
            if let Ok(result) = crate::remote::exec_owned_shell(target, &script, Some("powershell")) {
                if let Ok(probe) = self.parse_remote_probe_output(&result.stdout) {
                    return Ok(probe);
                }
            }
            let executable = self.executable_for_os(adapter, os);
            let mut extra = adapter.remote_extra_path_dirs(os);
            if matches!(self.dependency.and_then(|d| d.installer), Some(AcpInstaller::Npm)) {
                extra.insert(0, "$HOME/.cliora/acp".to_owned());
                extra.insert(1, "$HOME/.cliora/acp/node_modules/.bin".to_owned());
            }
            let probes = crate::remote::probe_executables_with_extra(
                target,
                &[(adapter.id().to_owned(), executable.to_owned())],
                &extra,
            )
            .map_err(|error| error.to_string())?;
            let found = probes.into_iter().next().filter(|item| item.installed);
            let package_name = self.dependency.map(|d| d.name).unwrap_or("").to_owned();
            let obsolete_package = self.dependency.and_then(|d| d.obsolete_package).map(str::to_owned);
            return Ok(match found {
                Some(item) => AcpDependencyProbe {
                    status: "installed",
                    package_name,
                    executable: self.executable.to_owned(),
                    path: None,
                    version: item.version,
                    managed: false,
                    obsolete_package,
                    obsolete_path: None,
                    detail: None,
                },
                None => AcpDependencyProbe {
                    status: match self.dependency {
                        Some(dep) if dep.installer.is_none() => "manual",
                        _ => "missing",
                    },
                    package_name,
                    executable: self.executable.to_owned(),
                    path: None,
                    version: None,
                    managed: false,
                    obsolete_package,
                    obsolete_path: None,
                    detail: self.dependency.map(|d| d.install_hint.to_owned()),
                },
            });
        }
        let script = self.remote_posix_probe_script(adapter, os);
        let result = crate::remote::exec_owned_shell(target, &script, Some("sh"))
            .map_err(|error| error.to_string())?;
        self.parse_remote_probe_output(&result.stdout)
    }

    pub(crate) fn remote_installed(&self, adapter: &dyn CliAdapter, target: &RemoteTarget) -> Result<bool, String> {
        let probe = self.remote_probe(adapter, target)?;
        Ok(probe.status == "installed")
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn remote_stdio(&self, adapter: &dyn CliAdapter, directory: &str, args: &[String]) -> String {
        self.remote_stdio_with_env(adapter, directory, args, &[])
    }

    pub(crate) fn remote_stdio_with_env(
        &self,
        adapter: &dyn CliAdapter,
        directory: &str,
        args: &[String],
        user_environment: &[(String, String)],
    ) -> String {
        let mut script = self.remote_lookup(adapter, RemoteOs::Linux);
        script.push_str("test -x \"$cliora_entry\" || { echo 'ACP executable unavailable' >&2; exit 127; }; ");
        let cli = quote(adapter.remote_command(RemoteOs::Linux));
        script.push_str(&format!(
            "cliora_cli=$(command -v {cli}) && test -x \"$cliora_cli\" || {{ echo 'CLI unavailable' >&2; exit 127; }}; "
        ));
        if let Some(program) = self.dependency.and_then(|dep| dep.program) {
            script.push_str(&format!("command -v {} >/dev/null || exit 127; ", quote(program)));
        }
        // User environment is exported BEFORE adapter removals, fixed variables,
        // and installation bindings so adapter isolation always takes precedence.
        for (key, value) in user_environment {
            if crate::env_vars::validate_env_key(key).is_ok() && !value.contains('\0') {
                script.push_str(&format!("export {key}={}; ", quote(value)));
            }
        }
        for key in self.environment.remove {
            script.push_str(&format!("unset {key}; "));
        }
        for (key, value) in self.environment.set {
            script.push_str(&format!("export {key}={}; ", quote(value)));
        }
        for key in self.environment.bind_installation {
            script.push_str(&format!("export {key}=\"$cliora_cli\"; "));
        }
        script.push_str(&format!("cd {} && exec \"$cliora_entry\"", quote(directory)));
        for arg in args {
            script.push(' ');
            script.push_str(&quote(arg));
        }
        script
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_probe_parser_distinguishes_installed_obsolete_and_missing() {
        let entry = crate::adapters::CODEX.acp().entry.unwrap();
        let installed = entry
            .parse_remote_probe_output("STATUS=installed\nPATH=/home/dev/.cliora/acp/bin/codex-acp\nMANAGED=1\nVERSION=v2.12.1\n")
            .unwrap();
        assert_eq!(installed.status, "installed");
        assert_eq!(installed.path.as_deref(), Some("/home/dev/.cliora/acp/bin/codex-acp"));
        assert_eq!(installed.version.as_deref(), Some("2.12.1"));
        assert!(installed.managed);

        let obsolete = entry
            .parse_remote_probe_output("STATUS=obsolete\nOBSOLETE_PATH=/usr/local/bin/codex-acp\nMANAGED=0\n")
            .unwrap();
        assert_eq!(obsolete.status, "obsolete");
        assert_eq!(obsolete.obsolete_package.as_deref(), Some("@zed-industries/codex-acp"));
        assert_eq!(obsolete.obsolete_path.as_deref(), Some("/usr/local/bin/codex-acp"));
        assert!(!obsolete.managed);

        let missing = entry.parse_remote_probe_output("STATUS=missing\n").unwrap();
        assert_eq!(missing.status, "missing");
        assert_eq!(missing.package_name, "@agentclientprotocol/codex-acp");

        let posix_script = entry.remote_posix_probe_script(&crate::adapters::CODEX, RemoteOs::Linux);
        assert!(posix_script.contains("@zed-industries/codex-acp"));
        assert!(posix_script.contains("@agentclientprotocol/codex-acp/package.json"));

        let win_script = entry.remote_windows_probe_script(&crate::adapters::CODEX, RemoteOs::Windows);
        assert!(win_script.contains("@zed-industries/codex-acp"));
        assert!(win_script.contains("STATUS=obsolete"));
    }
}
