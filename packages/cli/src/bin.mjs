#!/usr/bin/env node
import { runCli } from './cli.mjs';

try {
  process.exitCode = await runCli(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`fa: fatal: ${message}\n`);
  process.exitCode = 1;
}
