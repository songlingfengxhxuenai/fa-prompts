import { usageError } from './contracts.mjs';

/**
 * Minimal option parser.
 * spec: { name: 'flag' | 'string' | 'multi' }
 * Returns { options: { name: true | string | string[] }, positionals: string[] }.
 */
export function parseArgs(args, spec = {}, commandName = '') {
  const options = {};
  const positionals = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (endOfOptions) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
      const type = spec[name];
      if (type === undefined) {
        throw usageError(`未知选项 --${name}${commandName ? `（fa ${commandName}）` : ''}`);
      }
      if (type === 'flag') {
        if (inlineValue !== undefined) throw usageError(`选项 --${name} 不接受取值`);
        options[name] = true;
      } else {
        let value = inlineValue;
        if (value === undefined) {
          i += 1;
          if (i >= args.length) throw usageError(`选项 --${name} 缺少取值`);
          value = args[i];
        }
        if (type === 'multi') {
          if (!Array.isArray(options[name])) options[name] = [];
          options[name].push(value);
        } else {
          options[name] = value;
        }
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      throw usageError(`未知选项 ${arg}${commandName ? `（fa ${commandName}）` : ''}`);
    }
    positionals.push(arg);
  }

  return { options, positionals };
}
