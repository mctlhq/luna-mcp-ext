//! MCP server for Luna. `protocol` is plain Rust and runs in native tests;
//! `wasm` is the thin ABI v1 layer around it (see `contract/ABI.md`).

mod message;
pub mod protocol;
mod schema;

#[cfg(target_arch = "wasm32")]
mod wasm;
