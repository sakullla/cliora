//! Standalone cross-platform SSH remote agent binary (`cliora-remote-agent`).

use std::process::ExitCode;

use cliora_remote_agent::paths::HostEnv;
use cliora_remote_agent::protocol::PROTOCOL_NAME;
use cliora_remote_agent::server::{run_stdio, ServerConfig};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") | Some("-V") => {
            println!(
                "cliora-remote-agent {} ({PROTOCOL_NAME})",
                env!("CARGO_PKG_VERSION")
            );
            ExitCode::SUCCESS
        }
        Some("--session-request") => {
            use base64::Engine;
            let values = args
                .get(1)
                .and_then(|s| base64::engine::general_purpose::STANDARD.decode(s).ok())
                .and_then(|bytes| serde_json::from_slice::<Vec<String>>(&bytes).ok());
            match values.as_deref().map(cliora_remote_agent::session::run) {
                Some(Ok(code)) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
                Some(Err(err)) => {
                    eprintln!("Cliora session: {err}");
                    ExitCode::FAILURE
                }
                None => ExitCode::from(2),
            }
        }
        #[cfg(unix)]
        Some("--session-child") if args.len() >= 3 => {
            use std::os::unix::process::CommandExt;
            let error = std::process::Command::new(&args[2])
                .args(&args[3..])
                .current_dir(&args[1])
                .exec();
            eprintln!("Cliora terminal: {error}");
            ExitCode::FAILURE
        }
        Some("--session") => match cliora_remote_agent::session::run(&args[1..]) {
            Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
            Err(error) => {
                eprintln!("Cliora session: {error}");
                ExitCode::FAILURE
            }
        },
        Some("--stdio") => {
            let env = HostEnv::detect();
            if let Err(error) = run_stdio(env, ServerConfig::default()) {
                eprintln!("cliora-remote-agent fatal error: {error}");
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("Usage: cliora-remote-agent [--stdio | --version]");
            ExitCode::from(2)
        }
    }
}
