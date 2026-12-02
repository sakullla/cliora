//! Cliora standalone cross-platform remote SSH agent library.

pub mod cli_ops;
pub mod fs_ops;
pub mod history;
pub mod paths;
pub mod protocol;
pub mod server;
pub mod session;
#[cfg(unix)]
mod session_mux;
pub mod sys;
pub mod tx;
pub mod upload;

#[cfg(test)]
mod e2e_tests;

#[cfg(windows)]
mod windows_security;
#[cfg(windows)]
mod windows_terminal;
