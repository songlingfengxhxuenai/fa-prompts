import { MCP_NAMESPACE } from './protocol.mjs';

/**
 * Prompt name mapping: ref { category, slug } <-> `fa_<hex(category)>_<hex(slug)>`.
 *
 * Each component is the lowercase hexadecimal encoding of its UTF-8 bytes.
 * The result only uses `[a-z0-9_]`, starts with `fa_`, is injective (so
 * collision-free) and reversible; because hex never contains `_`, the two
 * components can never bleed into each other. Names avoid `:` and `%`, which
 * are known to cause trouble in some MCP clients.
 */

const NAME_PATTERN = new RegExp(`^${MCP_NAMESPACE}_([0-9a-f]+)_([0-9a-f]+)$`);
const MAX_NAME_LENGTH = 4096;

/**
 * @param {string} value
 * @returns {string} lowercase hex of the UTF-8 bytes
 */
export function encodeSegment(value) {
  if (typeof value !== 'string') {
    throw new TypeError('prompt name segment must be a string');
  }
  return Buffer.from(value, 'utf8').toString('hex');
}

/**
 * @param {{ category: string, slug: string }} ref
 * @returns {string}
 */
export function encodePromptName(ref) {
  if (
    ref === null ||
    typeof ref !== 'object' ||
    typeof ref.category !== 'string' ||
    typeof ref.slug !== 'string' ||
    ref.category.length === 0 ||
    ref.slug.length === 0
  ) {
    throw new TypeError('prompt ref must have non-empty string category and slug');
  }
  return `${MCP_NAMESPACE}_${encodeSegment(ref.category)}_${encodeSegment(ref.slug)}`;
}

/**
 * Decode a canonical MCP prompt name. Returns null for anything that is not
 * in canonical form (wrong prefix, uppercase hex, odd-length hex, non-hex
 * characters, invalid UTF-8, empty component, extra separators...).
 *
 * @param {unknown} name
 * @returns {{ category: string, slug: string } | null}
 */
export function decodePromptName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME_LENGTH) {
    return null;
  }
  const match = NAME_PATTERN.exec(name);
  if (match === null) {
    return null;
  }
  const categoryHex = match[1];
  const slugHex = match[2];
  if (categoryHex.length % 2 !== 0 || slugHex.length % 2 !== 0) {
    return null;
  }
  const category = Buffer.from(categoryHex, 'hex').toString('utf8');
  const slug = Buffer.from(slugHex, 'hex').toString('utf8');
  if (category.length === 0 || slug.length === 0) {
    return null;
  }
  // Reject invalid UTF-8 and any non-canonical spelling (e.g. overlong forms):
  // one ref must map to exactly one name and back.
  if (encodeSegment(category) !== categoryHex || encodeSegment(slug) !== slugHex) {
    return null;
  }
  return { category, slug };
}
