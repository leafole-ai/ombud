#!/usr/bin/env node
import { main } from './cli/main.js';

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`[diamind] erro fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
