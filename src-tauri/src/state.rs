use serde::Serialize;

/// 服务生命周期状态。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    Offline,
    Starting,
    Loading,
    Running,
    Stopping,
    Failed,
}

impl Phase {
    pub fn as_str(&self) -> &'static str {
        match self {
            Phase::Offline => "offline",
            Phase::Starting => "starting",
            Phase::Loading => "loading",
            Phase::Running => "running",
            Phase::Stopping => "stopping",
            Phase::Failed => "failed",
        }
    }
}

#[derive(Serialize, Clone)]
pub struct ServerStatus {
    pub phase: String,
    pub pid: Option<u32>,
    pub config_path: String,
    pub binary: String,
    pub error: Option<String>,
    pub started_at: Option<f64>,
    pub address: String,
    pub engine_mode: String,
}

/// /health 探测结果（keyless 端点）。
#[derive(Serialize, Clone)]
pub struct HealthPayload {
    pub online: bool,
    pub status: Option<String>,
    pub models: serde_json::Value,
}
