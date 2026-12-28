#!/usr/bin/env bash
set -euo pipefail

# 通用 AMD Linux KVMem + Radiance 启动脚本（自动发现已编译架构目录）
# 默认关闭 SSD 溢出（纯显存 + 系统 RAM），如需开启请设置 KVMEM_SSD_ENABLED=1

KVMEM_ROOT="${KVMEM_ROOT:-${HOME}/src/kvmem}"
if [[ -n "${KVMEM_BUILD_DIR:-}" ]]; then
  BUILD_DIR="${KVMEM_BUILD_DIR}"
else
  BUILD_DIR=""
  for d in "${KVMEM_ROOT}"/build/radiance-linux-*; do
    if [[ -x "${d}/bin/radiance-kvmem-server" ]]; then
      BUILD_DIR="${d}"
      break
    fi
  done
  BUILD_DIR="${BUILD_DIR:-${KVMEM_ROOT}/build/radiance-linux-gfx120x}"
fi
EXE="${BUILD_DIR}/bin/radiance-kvmem-server"
HOME_DIR="${BUILD_DIR}/radiance_home"
ROCM_ROOT="${ROCM_PATH:-${HIP_PATH:-/opt/rocm}}"

MODEL="${1:-${KVMEM_MODEL:-}}"
HOST="${KVMEM_HOST:-127.0.0.1}"
PORT="${KVMEM_PORT:-8000}"
MODEL_NAME="${KVMEM_MODEL_NAME:-qwen38}"

MAX_CTX="${KVMEM_MAX_CTX:-262144}"
BUDGET="${KVMEM_BUDGET:-13312}"
REPLAY="${KVMEM_REPLAY:-4096}"
BATCHED="${KVMEM_MAX_BATCHED_TOKENS:-256}"
HOST_MIB="${KVMEM_HOST_MIB:-3584}"
SSD_ENABLED="${KVMEM_SSD_ENABLED:-0}"
DISK_MIB="${KVMEM_DISK_MIB:-8192}"
DISK_PATH="${KVMEM_DISK_PATH:-${HOME}/.local/share/kvmem-ssd}"
KV_DTYPE="${KVMEM_KV_DTYPE:-bf16}"
STATE_DTYPE="${KVMEM_STATE_DTYPE:-f16}"
DRAFTER="${KVMEM_DRAFTER:-dflash2}"
SPEC_TOKENS="${KVMEM_SPEC_TOKENS:-7}"

if [[ -z "${MODEL}" ]]; then
  echo "用法: $0 /path/to/model.rad" >&2
  echo "或设置环境变量 KVMEM_MODEL" >&2
  exit 1
fi
if [[ ! -x "${EXE}" ]]; then
  echo "[error] 未找到可执行文件: ${EXE}" >&2
  echo "请先运行 scripts/build-kvmem-radiance.sh 编译" >&2
  exit 1
fi
if [[ ! -f "${MODEL}" ]]; then
  echo "[error] 模型文件不存在: ${MODEL}" >&2
  exit 1
fi

export ROCM_PATH="${ROCM_ROOT}"
export HIP_PATH="${ROCM_ROOT}"
export LD_LIBRARY_PATH="${ROCM_ROOT}/lib:${ROCM_ROOT}/llvm/lib${LD_LIBRARY_PATH:+:${LD_LIBRARY_PATH}}"

EXTRA_ARGS=()
if [[ "${SSD_ENABLED}" == "1" ]]; then
  mkdir -p "${DISK_PATH}"
  EXTRA_ARGS+=(--kvmem-disk-path "${DISK_PATH}" --kvmem-disk-mib "${DISK_MIB}")
fi
if [[ "${DRAFTER}" == "off" || "${SPEC_TOKENS}" == "0" ]]; then
  EXTRA_ARGS+=(--num-speculative-tokens 0)
else
  EXTRA_ARGS+=(--num-speculative-tokens "${SPEC_TOKENS}" --kvmem-drafter "${DRAFTER}")
fi

echo "启动 KVMem + Radiance (${BUILD_DIR##*/})"
echo "  模型: ${MODEL}"
echo "  地址: http://${HOST}:${PORT}  (logical_context=${MAX_CTX}, budget=${BUDGET}, replay=${REPLAY})"
if [[ "${SSD_ENABLED}" == "1" ]]; then
  echo "  缓存: kv=${KV_DTYPE}, state=${STATE_DTYPE}, drafter=${DRAFTER}, host=${HOST_MIB}MiB, ssd=${DISK_MIB}MiB (${DISK_PATH})"
else
  echo "  缓存: kv=${KV_DTYPE}, state=${STATE_DTYPE}, drafter=${DRAFTER}, host=${HOST_MIB}MiB, ssd=关闭（纯显存+RAM）"
fi

exec "${EXE}" \
  --model "${MODEL}" \
  --radiance-home "${HOME_DIR}" \
  --host "${HOST}" \
  --port "${PORT}" \
  --served-model-name "${MODEL_NAME}" \
  --tp 1 \
  --max-model-len "${MAX_CTX}" \
  --max-num-seqs 1 \
  --max-num-batched-tokens "${BATCHED}" \
  --gpu-headroom-mib 96 \
  --kv-cache-dtype "${KV_DTYPE}" \
  --state-cache-dtype "${STATE_DTYPE}" \
  --placement all_vram \
  --embedding-placement ram \
  --host-pool-mib 0 \
  --prefix-cache-mib 0 \
  --mm-max-patches 0 \
  --no-prefix-cache \
  --http-threads 4 \
  --kvmem-block-tokens 128 \
  --kvmem-budget "${BUDGET}" \
  --kvmem-replay-tokens "${REPLAY}" \
  --kvmem-host-mib "${HOST_MIB}" \
  --kvmem-sink-tokens -1 \
  --kvmem-recent-tokens -1 \
  --kvmem-rolling-generation \
  "${EXTRA_ARGS[@]}"
