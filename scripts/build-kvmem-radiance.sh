#!/usr/bin/env bash
set -euo pipefail

# 在 Linux 上自动探测本机 AMD GPU 架构并编译隔离版 KVMem + Radiance 引擎
# 也支持通过 KVMEM_ARCHS="gfx1100 gfx1201" 手动指定目标架构
# 依赖: git, cmake >= 3.24, ninja, python3, curl, ROCm HIP SDK (/opt/rocm)
# 与系统安装的 /usr/bin/radiance 完全隔离，不会覆盖任何系统文件。

KVMEM_DIR="${KVMEM_DIR:-${HOME}/src/kvmem}"
ROCM_ROOT="${ROCM_PATH:-/opt/rocm}"
JOBS="${JOBS:-8}"

detect_amd_archs() {
  local found=()
  if [[ -d /sys/class/kfd/kfd/topology/nodes ]]; then
    for props in /sys/class/kfd/kfd/topology/nodes/*/properties; do
      [[ -r "${props}" ]] || continue
      local ver
      ver="$(awk '/^gfx_target_version /{print $2; exit}' "${props}" 2>/dev/null || true)"
      if [[ -n "${ver}" && "${ver}" -gt 0 ]]; then
        local major=$((ver / 10000))
        local minor=$(((ver / 100) % 100))
        local step=$((ver % 100))
        local arch
        arch="$(printf 'gfx%d%x%x' "${major}" "${minor}" "${step}")"
        if [[ ! " ${found[*]} " =~ " ${arch} " ]]; then
          found+=("${arch}")
        fi
      fi
    done
  fi
  if [[ ${#found[@]} -eq 0 ]] && command -v rocminfo >/dev/null 2>&1; then
    while IFS= read -r a; do
      if [[ -n "${a}" && ! " ${found[*]} " =~ " ${a} " ]]; then
        found+=("${a}")
      fi
    done < <(rocminfo | awk '/Name:[[:space:]]+gfx[0-9a-f]+/{print $2}')
  fi
  if [[ ${#found[@]} -eq 0 ]]; then
    found=(gfx1200 gfx1201)
  fi
  echo "${found[*]}"
}

ARCH_LIST="${KVMEM_ARCHS:-$(detect_amd_archs)}"
read -r -a ARCHES <<< "${ARCH_LIST}"
ARCH_ARGS=()
for a in "${ARCHES[@]}"; do
  ARCH_ARGS+=(--arch "${a}")
done

BUILD_TAG="${KVMEM_BUILD_TAG:-$(IFS=-; echo "${ARCHES[*]}")}"
BUILD_SUBDIR="build/radiance-linux-${BUILD_TAG}"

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

echo "[4/4] 编译 KVMem + Radiance，目标架构: ${ARCH_LIST} -> ${BUILD_SUBDIR} ..."
python3 backends/radiance/tools/build.py --platform linux \
  --source build/radiance-native \
  --build "${BUILD_SUBDIR}" \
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
echo "  可执行文件: ${KVMEM_DIR}/${BUILD_SUBDIR}/bin/radiance-kvmem-server"
echo "  插件目录  : ${KVMEM_DIR}/${BUILD_SUBDIR}/radiance_home"
echo "提示: radctl 会自动发现 ~/src/kvmem/build/radiance-linux-* 下的最新构建产物。"
