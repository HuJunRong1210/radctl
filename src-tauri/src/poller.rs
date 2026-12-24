//! /health 轮询：在线 1s / 离线 10s，结果 emit 给前端并缓存最近一次。

use crate::server::ServerManager;
use crate::state::HealthPayload;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub fn start(app: AppHandle, mgr: Arc<ServerManager>) {
    tauri::async_runtime::spawn(async move {
        let client = match reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
        {
            Ok(c) => c,
            Err(_) => return,
        };
        loop {
            let url = mgr.health_url();
            let (payload, online) = match client.get(&url).send().await {
                Ok(r) if r.status().is_success() => {
                    let v = r.json::<serde_json::Value>().await.ok();
                    (
                        HealthPayload {
                            online: true,
                            status: v
                                .as_ref()
                                .and_then(|b| b.get("status"))
                                .and_then(|s| s.as_str())
                                .map(String::from),
                            models: v
                                .and_then(|b| b.get("models").cloned())
                                .unwrap_or(serde_json::Value::Null),
                        },
                        true,
                    )
                }
                _ => (
                    HealthPayload {
                        online: false,
                        status: None,
                        models: serde_json::Value::Null,
                    },
                    false,
                ),
            };
            mgr.set_health(payload.clone());
            mgr.sync_external_health(&app, online);
            let _ = app.emit("health", payload);
            tokio::time::sleep(Duration::from_secs(if online { 1 } else { 10 })).await;
        }
    });
}
