#!/usr/bin/env bash
set -euo pipefail

# 在 Linux 上编译通用 RDNA4 (gfx1200 + gfx1201) 的 KVMem + Radiance 引擎
# 依赖: git, cmake >= 3.24, ninja, python3, curl, ROCm HIP SDK (/opt/rocm)
# 与系统安装的 /usr/bin/radiance 完全隔离，不会覆盖任何系统文件。

KVMEM_DIR="${KVMEM_DIR:-${HOME}/src/kvmem}"
ROCM_ROOT="${ROCM_PATH:-/opt/rocm}"
JOBS="${JOBS:-8}"
ARCH_ARGS=(--arch gfx1200 --arch gfx1201)

if [[ ! -d "${KVMEM_DIR}/.git" ]]; then
  echo "[1/4] 克隆 kvmem/kvmem 到 ${KVMEM_DIR} ..."
  mkdir -p "$(dirname "${KVMEM_DIR}")"
  git clone --depth=1 https://github.com/kvmem/kvmem.git "${KVMEM_DIR}"
fi

cd "${KVMEM_DIR}"

if [[ ! -f build/deps/include/nlohmann/json.hpp ]]; then
  echo "[2/4] 下载 nlohmann/json.hpp 单头文件（隔离目录，不碰系统）..."
  mkdir -p build/deps/include/nlohmann
  curl -fsSL "https://github.com/nlohmann/json/releases/download/v3.11.3/json.hpp" \
    -o build/deps/include/nlohmann/json.hpp
fi

if [[ ! -d build/radiance-native ]]; then
  echo "[3/4] 拉取锁定版 radiance 2.2.0 并应用 KVMem 补丁 ..."
  python3 backends/radiance/tools/prepare_native.py --destination build/radiance-native
fi

echo "[4/4] 编译通用 RDNA4 (gfx1200;gfx1201) KVMem + Radiance ..."
python3 backends/radiance/tools/build.py --platform linux \
  --source build/radiance-native \
  --build build/radiance-linux-gfx120x \
  --rocm "${ROCM_ROOT}" \
  "${ARCH_ARGS[@]}" \
  --json-include build/deps/include \
  --ffmpeg OFF \
  --jobs "${JOBS}" \
  --target radiance-kvmem-server \
  --target qwen35_w8a8 \
  --target qwen35_fp8 \
  --target libr4d \
  --target libavx \
  --target libref \
  --target spechub

echo "编译完成:"
echo "  可执行文件: ${KVMEM_DIR}/build/radiance-linux-gfx120x/bin/radiance-kvmem-server"
echo "  插件目录  : ${KVMEM_DIR}/build/radiance-linux-gfx120x/radiance_home"
