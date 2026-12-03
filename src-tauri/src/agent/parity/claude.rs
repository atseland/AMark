//! The Claude stub: a `claude` that speaks stream-json and asks through the `approve` MCP tool,
//! run by the real Claude provider.

use super::Stub;
use crate::agent::provider::claude::Claude;
use crate::agent::provider::{Provider, ProviderId};
use std::path::Path;
use std::sync::Arc;

pub struct ClaudeStub;

/// Writes an executable Python stub (`name`) and the shared module into `dir`.
pub fn write_python_stub(dir: &Path, name: &str, source: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(dir.join("stub_common.py"), include_str!("stub_common.py")).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, source).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

impl Stub for ClaudeStub {
    fn id(&self) -> ProviderId {
        ProviderId::Claude
    }

    fn install(&self, dir: &Path) -> Arc<dyn Provider> {
        Arc::new(Claude::with_binary(write_python_stub(dir, "claude", include_str!("stub_claude.py"))))
    }
}
