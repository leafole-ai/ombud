#!/usr/bin/env node
// Bundle do Ombud para Node SEA: dist/index.js -> dist-bundle/ombud.bundle.cjs
// + sea-config.json (caminhos absolutos). Usado por build.bat/build.sh/build.command.
// CJS (não ESM) porque dependências como commander são CJS e fazem require()
// de builtins em tempo de carga — o formato CJS do esbuild lida com isso nativamente.
import fs from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const root = process.cwd();
const outDir = path.join(root, 'dist-bundle');
const bundlePath = path.join(outDir, 'ombud.bundle.cjs');
const seaConfigPath = path.join(outDir, 'sea-config.json');
const blobPath = path.join(outDir, 'sea-prep.blob');

await fs.mkdir(outDir, { recursive: true });

await build({
  entryPoints: [path.join(root, 'dist', 'index.js')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  outfile: bundlePath,
  logLevel: 'info',
});

await fs.writeFile(
  seaConfigPath,
  JSON.stringify(
    {
      main: bundlePath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
    },
    null,
    2,
  ),
  'utf8',
);

console.log(`[bundle] ${bundlePath}`);
console.log(`[bundle] ${seaConfigPath}`);
