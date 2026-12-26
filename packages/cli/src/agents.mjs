import { statSync } from 'node:fs';
import path from 'node:path';

/**
 * Read-only probe for agents that may already be installed. Nothing is
 * executed: we only look for executables on PATH and well-known config
 * directories under the (possibly isolated) home directory.
 */
export const AGENT_DEFINITIONS = Object.freeze([
  {
    id: 'claude',
    name: 'Claude Code',
    bins: ['claude'],
    markers: ['.claude'],
    syncTarget: 'claude',
    mcpClient: 'claude',
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    bins: ['codex'],
    markers: ['.codex'],
    syncTarget: 'codex',
    mcpClient: 'codex',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    bins: ['cursor', 'cursor-agent'],
    markers: ['.cursor'],
    syncTarget: 'cursor',
    mcpClient: 'cursor',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    bins: ['gemini'],
    markers: ['.gemini'],
    syncTarget: 'gemini',
    mcpClient: 'gemini',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    bins: ['opencode'],
    markers: ['.config/opencode', '.opencode'],
    syncTarget: 'opencode',
    mcpClient: 'opencode',
  },
  {
    id: 'skill',
    name: 'Agent Skills',
    bins: [],
    markers: ['.agents'],
    syncTarget: 'skill',
    mcpClient: null,
  },
  {
    id: 'openwebui',
    name: 'Open WebUI',
    bins: ['open-webui', 'openwebui'],
    markers: ['.open-webui'],
    syncTarget: 'openwebui',
    mcpClient: null,
  },
]);

function pathDirs(env) {
  const raw = env.PATH ?? env.Path ?? '';
  const separator = process.platform === 'win32' ? ';' : ':';
  return String(raw).split(separator).map((dir) => dir.trim()).filter(Boolean);
}

function binaryNames(bin, env, platform) {
  if (platform !== 'win32') return [bin];
  const exts = String(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  const names = new Set([bin]);
  for (const ext of exts) {
    names.add(`${bin}${ext.toLowerCase()}`);
    names.add(`${bin}${ext.toUpperCase()}`);
  }
  return [...names];
}

function statOrNull(target) {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

/**
 * Returns one entry per known agent:
 * { id, name, syncTarget, mcpClient, detected, binaries, markersFound }.
 */
export function detectAgents({ env = process.env, home, platform = process.platform } = {}) {
  const dirs = pathDirs(env);
  return AGENT_DEFINITIONS.map((definition) => {
    const binaries = [];
    for (const bin of definition.bins) {
      for (const dir of dirs) {
        for (const name of binaryNames(bin, env, platform)) {
          const full = path.join(dir, name);
          const stat = statOrNull(full);
          if (stat !== null && stat.isFile() && !binaries.includes(full)) binaries.push(full);
        }
      }
    }
    const markersFound = [];
    if (typeof home === 'string' && home !== '') {
      for (const marker of definition.markers) {
        const full = path.join(home, ...marker.split('/'));
        if (statOrNull(full) !== null) markersFound.push(full);
      }
    }
    return {
      id: definition.id,
      name: definition.name,
      syncTarget: definition.syncTarget,
      mcpClient: definition.mcpClient,
      detected: binaries.length > 0 || markersFound.length > 0,
      binaries,
      markersFound,
    };
  });
}
