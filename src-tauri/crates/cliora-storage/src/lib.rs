//! Local SQLite storage and schema migrations for Cliora.
//!
//! Zero dependency on `tauri` or CLI adapters.

pub mod database;
pub mod env_vars;

pub use database::{
    prune_mobile_remote_audit, prune_secret_audit, remove_later_fixture_tables, Database,
    OpenError, LATEST_VERSION, WRITE_SLICE,
};
