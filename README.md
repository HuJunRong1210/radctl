# radctl

**radiance 本地推理服务器的桌面控制台** —— 用 Rust + [Tauri 2](https://tauri.app) 编写，
把启动/停止服务、观察模型加载、编辑配置文件这几件日常操作收进一个原生窗口。

## 功能

- **服务管理** —— 启动 / 停止 / 重启 radiance 进程
  - 启动前自动 `radiance --check` 预检配置，并做单实例互斥（已有实例在跑则拒绝重复启动）
  - 停止走 SIGTERM，给 30 秒 drain 时间，超时才 SIGKILL
  - 实时日志流（错误/警告着色，500ms 批量渲染，上限 5000 行）
- **模型加载进度** —— 启动后实时显示加载百分比、已读/总量、读取速率
  - 原理：客户端拉起 radiance 时注入 `RADIANCE_LOG=debug` 与 `RADIANCE_DEBUG_LOAD_EVERY_MIB=256`，
    解析其 stdout/stderr 里的进度日志行（`load: X of Y read, … GB/s, …`）
  - 顶栏状态 chip + 服务页进度条面板两处展示；warm-up 预热阶段单独提示
  - 服务转为 Running 时兜底补发 100%，日志行缺失也不会卡在中间
- **官方 dashboard 内嵌** —— 独立 WebviewWindow 直接加载官方 dashboard，无需开浏览器
- **系统托盘常驻** —— 托盘图标随状态变色（绿=运行 / 琥珀=启动加载 / 红=失败 / 灰=离线）
  - 右键菜单：状态行 + 启动/停止/重启（按当前阶段启用/禁用）+ 打开主窗口/dashboard + 两种退出
  - 关闭主窗口 = 隐藏到托盘，radiance 服务继续运行
  - 「退出并停止服务」走完整停止管线后退出；「退出（保留服务后台运行）」客户端退出、已拉起的服务留在后台
  - 应用已常驻时再次启动 → 聚焦已有主窗口，不会起第二实例
- **radiance.yaml 图形化编辑** —— 表单 / 源码双模式
  - 基于 [eemeli/yaml](https://github.com/eemeli/yaml) 解析：保留注释、键序、未知键，
    表单只改动已知键，round-trip 不伤原文件
  - **安全保存管线**：新内容先写 `.yaml.tmp` → `radiance --check` 不通过直接拒写 →
    通过才备份 `.bak-<时间戳>`（滚动保留 10 份）→ 写入正身
  - 配置页提供备份列表与一键回滚

> 说明：加载进度只对 **radctl 自己拉起** 的 radiance 实例有效（外部手动启动的实例没有日志管道）。

## 环境要求

- Linux x86-64（Wayland / X11 桌面）
- 系统依赖：`webkit2gtk-4.1`、`libappindicator3` 等（Tauri Linux 标准依赖）
- `radiance` 可执行文件：默认从 `PATH` 查找（`which radiance`），
  也可用环境变量 `RADCTL_BIN` 显式指定
- 配置文件：默认 `~/radiance.yaml`，可用 `RADCTL_CONFIG` 覆盖

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `RADCTL_BIN` | `which radiance` | radiance 可执行文件路径 |
| `RADCTL_CONFIG` | `~/radiance.yaml` | 配置文件路径 |

## 运行（AppImage）

```sh
./radctl_0.1.0_amd64.AppImage
```

## 从源码构建

```sh
# 前置：Rust 工具链、Node 18+、Tauri Linux 系统依赖
# （见 https://v2.tauri.app/start/prerequisites/）
npm install
npm run tauri dev      # 开发模式（热重载）
npm run tauri build    # release 构建 + 出 AppImage
```

- AppImage 输出：`src-tauri/target/release/bundle/appimage/`
- 测试：`cd src-tauri && cargo test`（进度日志解析、安全保存管线、托盘映射等共 12 个）

## 架构

- **前端**：React 18 + TypeScript + Tailwind CSS 3（Vite 5 构建）
- **后端**：Rust（tokio + reqwest/rustls + serde；YAML 用 eemeli/yaml 2.x）
- **状态机**：`Offline → Starting → Loading → Running → Stopping / Failed`，
  由后端健康轮询（`/health`）驱动，前端通过事件订阅同步

前后端通过 Tauri IPC 通信：

| 类型 | 名称 | 说明 |
|---|---|---|
| command | `server_status` / `health_last` | 拉当前状态 |
| command | `server_start` / `server_stop` / `server_restart` | 服务控制 |
| command | `config_load` / `config_check` / `config_save` / `config_backups` / `config_restore` | 配置读写与备份 |
| command | `dashboard_open` / `dashboard_close` | dashboard 窗口 |
| event | `server-state` | 状态机变迁 |
| event | `log-line` | 日志行（level 已归类） |
| event | `health` | 健康轮询结果（online + 各模型状态） |
| event | `load-progress` | 加载进度 `{kind, frac, read, total, rate}` |

## 目录结构

```
├── src/                    # 前端
│   ├── App.tsx             # 外壳：导航 + 顶栏状态条
│   ├── lib/ipc.ts          # IPC 类型与调用封装
│   ├── lib/radyaml.ts      # YAML 文档模型（保留注释/键序）
│   └── pages/
│       ├── ServicePage.tsx # 服务控制 + 进度 + 日志
│       ├── ConfigPage.tsx  # 配置编辑（表单/源码）
│       └── DashboardPage.tsx
└── src-tauri/src/
    ├── lib.rs              # 命令注册 + setup
    ├── server.rs           # 进程管理、状态机、进度解析
    ├── config.rs           # YAML 加载/校验/安全保存/备份
    ├── tray.rs             # 系统托盘（状态图标 + 右键菜单）
    ├── poller.rs           # /health 轮询
    └── state.rs            # Phase / ServerStatus 等共享类型
```

## License

待定（当前默认保留所有权利）。
