import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { failureError } from './contracts.mjs';

export function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Split an absolute path into the filesystem root plus each component below it. */
export function chainComponents(target) {
  const resolved = path.resolve(target);
  const { root } = path.parse(resolved);
  const segments = resolved.slice(root.length).split(path.sep).filter(Boolean);
  const components = [root];
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    components.push(current);
  }
  return { resolved, root, components };
}

/**
 * Walk every component from the filesystem root down to `target` (inclusive)
 * with lstat. Returns the first unsafe component or null when the chain is
 * clean or stops at a component that does not exist yet (deeper components
 * cannot exist in that case either).
 */
export function findUnsafeChainComponent(target, { finalKind = 'any' } = {}) {
  const { components } = chainComponents(target);
  for (let index = 0; index < components.length; index += 1) {
    const component = components[index];
    const stat = lstatOrNull(component);
    if (stat === null) return null;
    if (stat.isSymbolicLink()) return { component, reason: 'link' };
    const isLast = index === components.length - 1;
    if (!isLast) {
      if (!stat.isDirectory()) return { component, reason: 'not-directory' };
    } else if (finalKind === 'dir' && !stat.isDirectory()) {
      return { component, reason: 'not-directory' };
    } else if (finalKind === 'file' && !stat.isFile()) {
      return { component, reason: 'not-file' };
    }
  }
  return null;
}

function describeIssue(issue) {
  if (issue.reason === 'link') return '是符号链接或目录联接';
  if (issue.reason === 'not-file') return '不是普通文件';
  return '不是目录';
}

/** Throw UNSAFE_PATH when any existing component of the path chain is a link or wrong type. */
export function assertPathChainSafe(target, { label = '路径', finalKind = 'any' } = {}) {
  const issue = findUnsafeChainComponent(target, { finalKind });
  if (issue !== null) {
    throw failureError('UNSAFE_PATH', `${label}路径中存在不安全的组件（${describeIssue(issue)}）: ${issue.component}`);
  }
  return path.resolve(target);
}

/**
 * Safely create `target` as a real directory. Every existing ancestor (from
 * the filesystem root down, including the home parent chain) is checked with
 * lstat before anything is created; missing components are then created one
 * level at a time, re-checking each parent and verifying the new directory is
 * not a link. Never follows a symlink or junction.
 */
export function ensureDirChainSafe(target, { label = '目录' } = {}) {
  const resolved = path.resolve(target);
  const preIssue = findUnsafeChainComponent(resolved, { finalKind: 'dir' });
  if (preIssue !== null) {
    throw failureError('UNSAFE_PATH', `${label}路径中存在不安全的组件（${describeIssue(preIssue)}）: ${preIssue.component}`);
  }
  const { components } = chainComponents(resolved);
  let deepestExisting = 0;
  for (let index = 0; index < components.length; index += 1) {
    if (lstatOrNull(components[index]) === null) break;
    deepestExisting = index;
  }
  for (let index = deepestExisting + 1; index < components.length; index += 1) {
    const component = components[index];
    const parent = components[index - 1];
    const parentStat = lstatOrNull(parent);
    if (parentStat === null || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw failureError('UNSAFE_PATH', `${label}的父级不是普通目录（或是链接）: ${parent}`);
    }
    try {
      mkdirSync(component, { mode: 0o755 });
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw failureError('IO_ERROR', `无法创建${label} ${component}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const stat = lstatOrNull(component);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw failureError('UNSAFE_PATH', `${label}不是普通目录（或是链接）: ${component}`);
    }
  }
  const finalStat = lstatOrNull(resolved);
  if (finalStat === null || finalStat.isSymbolicLink() || !finalStat.isDirectory()) {
    throw failureError('UNSAFE_PATH', `${label}不是普通目录（或是链接）: ${resolved}`);
  }
  return resolved;
}
