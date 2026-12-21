#!/bin/bash
# Ombud — build nativo macOS (Node SEA). Gera dist/macos/ombud-arm64, ombud-x64 (se possível) e ombud (universal via lipo).
set -euo pipefail
cd "$(dirname "$0")"

NODE_VERSION="${OMBUD_BUILD_NODE_VERSION:-24.22.1}"
FUSE="NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"

step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'ERRO: %s\n' "$*" >&2; exit 1; }

step "Ombud native build (macOS) — Node base v${NODE_VERSION}"

command -v node >/dev/null 2>&1 || fail "Node.js não encontrado no PATH (necessário para compilar; o executável final NÃO precisa de Node)."
command -v npm >/dev/null 2>&1 || fail "npm não encontrado no PATH."
command -v curl >/dev/null 2>&1 || fail "curl não encontrado no PATH."
HOST_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
[ "${HOST_MAJOR}" -ge 24 ] 2>/dev/null || fail "Node.js 24+ é necessário para compilar (detectado: $(node -v))."
echo "Node local: $(node -v) | npm $(npm --version)"
if ! command -v codesign >/dev/null 2>&1; then
  fail "codesign não encontrado. Instale as Xcode Command Line Tools: xcode-select --install"
fi

case "$(uname -m)" in
  arm64) HOST_ARCH="arm64" ;;
  x86_64) HOST_ARCH="x64" ;;
  *) fail "Arquitetura não suportada: $(uname -m)." ;;
esac
OTHER_ARCH="arm64"
[ "${HOST_ARCH}" = "arm64" ] && OTHER_ARCH="x64"

step "[1/7] Instalando dependências..."
if [ -f package-lock.json ]; then npm ci; else npm install; fi

step "[2/7] Typecheck..."
npm run typecheck

step "[3/7] Compilando TypeScript..."
npm run build

step "[4/7] Gerando bundle SEA..."
node scripts/bundle.mjs
node --experimental-sea-config dist-bundle/sea-config.json

build_one() {
  local arch="$1"
  local out="dist/macos/ombud-${arch}"
  local archive="dist-bundle/node-v${NODE_VERSION}-darwin-${arch}.tar.xz"
  local url="https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-${arch}.tar.xz"
  local extract_dir="dist-bundle/node-extract-darwin-${arch}"
  local node_bin=""

  step "Construindo binário macOS ${arch}..."
  mkdir -p "dist/macos" "${extract_dir}"
  if [ ! -s "${archive}" ]; then
    if ! curl -fsSL "${url}" -o "${archive}"; then
      echo "[aviso] Download do Node darwin-${arch} falhou." >&2
      rm -f "${archive}"
    fi
  fi
  if [ -s "${archive}" ]; then
    tar -xJf "${archive}" -C "${extract_dir}"
    local candidate="${extract_dir}/node-v${NODE_VERSION}-darwin-${arch}/bin/node"
    [ -f "${candidate}" ] && node_bin="${candidate}"
  fi
  if [ -z "${node_bin}" ] && [ "${arch}" = "${HOST_ARCH}" ]; then
    echo "[aviso] Usando o Node local como base para a arquitetura nativa." >&2
    node_bin="$(command -v node)"
  fi
  [ -n "${node_bin}" ] && [ -f "${node_bin}" ] || return 1

  cp "${node_bin}" "${out}"
  chmod +x "${out}"
  codesign --remove-signature "${out}" >/dev/null 2>&1 || true
  ./node_modules/.bin/postject "${out}" NODE_SEA_BLOB dist-bundle/sea-prep.blob \
    --sentinel-fuse "${FUSE}" --macho-segment-name NODE_SEA
  codesign -f -s - --timestamp=none "${out}"
  chmod +x "${out}"
}

step "[5/7] Binário da arquitetura nativa (${HOST_ARCH})..."
build_one "${HOST_ARCH}" || fail "Falha ao construir o binário nativo (${HOST_ARCH}). Detalhes acima."

step "[6/7] Binário da outra arquitetura (${OTHER_ARCH}, best-effort)..."
if build_one "${OTHER_ARCH}"; then
  echo "Arquitetura ${OTHER_ARCH}: OK"
else
  echo "[aviso] Não foi possível construir o binário ${OTHER_ARCH}; seguindo apenas com o nativo." >&2
fi

step "[7/7] Binário universal e validação..."
if [ -f dist/macos/ombud-arm64 ] && [ -f dist/macos/ombud-x64 ] && command -v lipo >/dev/null 2>&1; then
  lipo -create dist/macos/ombud-arm64 dist/macos/ombud-x64 -output dist/macos/ombud
  codesign -f -s - --timestamp=none dist/macos/ombud
  chmod +x dist/macos/ombud
  echo "Universal (arm64+x64): dist/macos/ombud"
elif [ -f "dist/macos/ombud-${HOST_ARCH}" ]; then
  cp "dist/macos/ombud-${HOST_ARCH}" dist/macos/ombud
  chmod +x dist/macos/ombud
  echo "[aviso] Sem lipo ou sem ambos os binários: dist/macos/ombud é cópia do nativo (${HOST_ARCH})." >&2
fi

"./dist/macos/ombud-${HOST_ARCH}" --version

printf '\nBuild concluído:\n'
ls -la dist/macos
echo "Nota Gatekeeper: os binários são ad-hoc assinados (sem notarização). Se o macOS bloquear um binário baixado da internet, remova a quarentena com:"
echo "  xattr -d com.apple.quarantine dist/macos/ombud"
