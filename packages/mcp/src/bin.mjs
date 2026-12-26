#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runMcp } from './bridge.mjs';
import { EXIT_CODES, parseCliArgs, usageText } from './cli.mjs';
import { CINDY_CONFIG_NOTE, MCP_CONFIG_CLIENTS, mcpConfig } from './configs.mjs';

function readVersion() {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // fall through
  }
  return '1.0.0';
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

async function main(argv) {
  const parsed = parseCliArgs(argv);
  if (parsed.error !== undefined) {
    process.stderr.write(`fa-mcp: ${parsed.error}\n\n${usageText()}\n`);
    return EXIT_CODES.USAGE;
  }
  if (parsed.help) {
    process.stdout.write(`${usageText()}\n`);
    return EXIT_CODES.OK;
  }
  if (parsed.version) {
    process.stdout.write(`${readVersion()}\n`);
    return EXIT_CODES.OK;
  }
  if (parsed.command === 'config-list') {
    process.stdout.write(`${MCP_CONFIG_CLIENTS.join('\n')}\n`);
    return EXIT_CODES.OK;
  }
  if (parsed.command === 'config') {
    try {
      const text = mcpConfig(parsed.client, { root: parsed.root, prefix: parsed.prefix });
      process.stdout.write(`${text}\n`);
      if (parsed.client === 'cindy') {
        process.stderr.write(`${CINDY_CONFIG_NOTE}\n`);
      }
      return EXIT_CODES.OK;
    } catch (error) {
      process.stderr.write(`fa-mcp: ${errorText(error)}\n`);
      return typeof error?.exitCode === 'number' ? error.exitCode : EXIT_CODES.ERROR;
    }
  }

  try {
    return await runMcp({ root: parsed.root, prefix: parsed.prefix, args: argv });
  } catch (error) {
    process.stderr.write(`fa-mcp: ${errorText(error)}\n`);
    return typeof error?.exitCode === 'number' ? error.exitCode : EXIT_CODES.ERROR;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`fa-mcp: fatal: ${errorText(error)}\n`);
  process.exitCode = EXIT_CODES.ERROR;
}
