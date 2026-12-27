//! Standalone self-hosted E2EE WebSocket relay binary (`cliora-mobile-relay`).

use std::process::ExitCode;

use cliora_mobile_relay::config::{emit_log, LogLevel};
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
            let log_format = config.log_format;
            let log_level = config.log_level;
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(err) => {
                    emit_log(
                        log_format,
                        log_level,
                        LogLevel::Error,
                        "runtime_init_failed",
                        &[("err", &err.to_string())],
                    );
                    return ExitCode::FAILURE;
                }
            };

            runtime.block_on(async move {
                let web_dir_enabled = config.web_dir.is_some();
                let web_push_enabled = config.enable_web_push;
                let trusted_proxies_count = config.trusted_proxies.len().to_string();
                let handle = match RelayServer::bind(config).await {
                    Ok(h) => h,
                    Err(err) => {
                        emit_log(
                            log_format,
                            log_level,
                            LogLevel::Error,
                            "bind_failed",
                            &[("err", &err.to_string())],
                        );
                        return ExitCode::FAILURE;
                    }
                };

                let bind_str = handle.local_addr().to_string();
                let metrics_str = handle
                    .metrics_addr()
                    .map(|addr| addr.to_string())
                    .unwrap_or_else(|| "disabled".to_owned());
                emit_log(
                    log_format,
                    log_level,
                    LogLevel::Info,
                    "relay_listening",
                    &[
                        ("version", env!("CARGO_PKG_VERSION")),
                        ("protocol", PROTOCOL_NAME),
                        ("bind", &bind_str),
                        ("metrics_bind", &metrics_str),
                        ("static_web", if web_dir_enabled { "true" } else { "false" }),
                        ("web_push", if web_push_enabled { "true" } else { "false" }),
                        ("trusted_proxies", &trusted_proxies_count),
                    ],
                );

                wait_for_shutdown_signal().await;
                emit_log(
                    log_format,
                    log_level,
                    LogLevel::Info,
                    "relay_shutting_down",
                    &[],
                );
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
