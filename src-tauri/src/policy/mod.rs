//! Agent edit policy. The pure logic is in `core.rs` (also compiled into the `amark` command line
//! tool through a `#[path]` include, so it must not use Tauri types); the Tauri commands are in
//! `commands.rs`.

pub mod commands;
mod core;

pub use self::core::*;
