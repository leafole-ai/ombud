#!/usr/bin/env bash
# Ombud — build nativo Linux (Node SEA). Gera dist/linux/ombud (+ ombud-x64 quando x86_64).
set -euo pipefail
cd "$(dirname "$0")"

NODE_VERSION="${OMBUD_BUILD_NODE_VERSION:-24.22.1}"
FUSE="NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"

step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'ERRO: %s\n' "$*" >&2; exit 1; }

step "Ombud native build (Linux) — Node base v${NODE_VERSION}"

command -v node >/dev/null 2>&1 || fail "Node.js não encontrado no PATH (necessário para compilar; o executável final NÃO precisa de Node)."
command -v npm >/dev/null 2>&1 || fail "npm não encontrado no PATH."
command -v curl >/dev/null 2>&1 || fail "curl não encontrado no PATH (necessário para baixar o Node oficial)."
HOST_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
[ "${HOST_MAJOR}" -ge 24 ] 2>/dev/null || fail "Node.js 24+ é necessário para compilar (detectado: $(node -v))."
echo "Node local: $(node -v) | npm $(npm --version)"

case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) fail "Arquitetura não suportada: $(uname -m) (suportado: x86_64, aarch64)." ;;
esac

step "[1/7] Instalando dependências..."
if [ -f package-lock.json ]; then npm ci; else npm install; fi

step "[2/7] Typecheck..."
npm run typecheck

step "[3/7] Compilando TypeScript..."
npm run build

step "[4/7] Gerando bundle SEA..."
node scripts/bundle.mjs
node --experimental-sea-config dist-bundle/sea-config.json

step "[5/7] Obtendo binário Node oficial (linux-${ARCH})..."
mkdir -p dist-bundle/node-extract "dist/linux"
ARCHIVE="dist-bundle/node-v${NODE_VERSION}-linux-${ARCH}.tar.xz"
URL="https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${ARCH}.tar.xz"
NODE_BIN=""
if [ ! -s "${ARCHIVE}" ]; then
  if ! curl -fsSL "${URL}" -o "${ARCHIVE}"; then
    echo "[aviso] Download do Node oficial falhou; tentando fallback para o Node local." >&2
    rm -f "${ARCHIVE}"
  fi
fi
if [ -s "${ARCHIVE}" ]; then
  tar -xJf "${ARCHIVE}" -C dist-bundle/node-extract
  CANDIDATE="dist-bundle/node-extract/node-v${NODE_VERSION}-linux-${ARCH}/bin/node"
  [ -f "${CANDIDATE}" ] && NODE_BIN="${CANDIDATE}"
fi
if [ -z "${NODE_BIN}" ]; then
  echo "[aviso] Usando o Node local como base (a injeção exige binário oficial com sentinel SEA)." >&2
  NODE_BIN="$(command -v node)"
fi
[ -f "${NODE_BIN}" ] || fail "Nenhum binário Node disponível como base do executável."

step "[6/7] Injetando bundle em dist/linux/ombud..."
OUT="dist/linux/ombud"
cp "${NODE_BIN}" "${OUT}"
chmod +x "${OUT}"
./node_modules/.bin/postject "${OUT}" NODE_SEA_BLOB dist-bundle/sea-prep.blob --sentinel-fuse "${FUSE}"
chmod +x "${OUT}"
if [ "${ARCH}" = "x64" ]; then
  cp "${OUT}" dist/linux/ombud-x64
  chmod +x dist/linux/ombud-x64
fi

step "[7/7] Validando executável..."
"${OUT}" --version

printf '\nBuild concluído:\n  %s/%s\n' "${PWD}" "${OUT}"
if [ "${ARCH}" = "x64" ]; then printf '  %s/dist/linux/ombud-x64\n' "${PWD}"; fi
if command -v ldd >/dev/null 2>&1; then
  echo "Dependências dinâmicas (ldd):"
  ldd "${OUT}" || true
fi
echo "Nota: o binário requer glibc compatível (distribuições modernas). Rode 'ldd dist/linux/ombud' para conferir."
