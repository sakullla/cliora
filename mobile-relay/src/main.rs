//! Standalone self-hosted E2EE WebSocket relay binary (`cliora-mobile-relay`).

use std::process::ExitCode;

use cliora_mobile_relay::{
    derive_room_token_b64, parse_cli_args, CliCommand, RelayServer, CLI_USAGE,
};
use mobile_protocol::PROTOCOL_NAME;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = match parse_cli_args(&args, |key| std::env::var(key).ok()) {
        Ok(cmd) => cmd,
        Err(err) => {
            eprintln!("cliora-mobile-relay: {err}");
            return ExitCode::from(2);
        }
    };

    match command {
        CliCommand::Help => {
            print!("{CLI_USAGE}");
            ExitCode::SUCCESS
        }
        CliCommand::Version => {
            println!(
                "cliora-mobile-relay {} ({PROTOCOL_NAME})",
                env!("CARGO_PKG_VERSION")
            );
            ExitCode::SUCCESS
        }
        CliCommand::DeriveToken {
            room_id,
            server_secret,
        } => match derive_room_token_b64(server_secret.as_slice(), &room_id) {
            Ok(token_b64) => {
                println!("{token_b64}");
                ExitCode::SUCCESS
            }
            Err(err) => {
                eprintln!("cliora-mobile-relay: {err}");
                ExitCode::FAILURE
            }
        },
        CliCommand::Serve(config) => {
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(err) => {
                    eprintln!("cliora-mobile-relay: failed to initialize async runtime: {err}");
                    return ExitCode::FAILURE;
                }
            };

            runtime.block_on(async move {
                let web_dir_enabled = config.web_dir.is_some();
                let handle = match RelayServer::bind(config).await {
                    Ok(h) => h,
                    Err(err) => {
                        eprintln!("cliora-mobile-relay: failed to bind relay server: {err}");
                        return ExitCode::FAILURE;
                    }
                };

                if web_dir_enabled {
                    eprintln!(
                        "cliora-mobile-relay {} ({PROTOCOL_NAME}) listening on {} (/ws, /healthz, /* static web)",
                        env!("CARGO_PKG_VERSION"),
                        handle.local_addr()
                    );
                } else {
                    eprintln!(
                        "cliora-mobile-relay {} ({PROTOCOL_NAME}) listening on {} (/ws, /healthz)",
                        env!("CARGO_PKG_VERSION"),
                        handle.local_addr()
                    );
                }

                wait_for_shutdown_signal().await;
                eprintln!("cliora-mobile-relay: shutting down");
                handle.shutdown().await;
                ExitCode::SUCCESS
            })
        }
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
