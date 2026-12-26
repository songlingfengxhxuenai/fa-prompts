export const CLI_EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
});

export class CliError extends Error {
  constructor(code, message, exitCode = CLI_EXIT_CODES.ERROR) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function usageError(message) {
  return new CliError('USAGE', message, CLI_EXIT_CODES.USAGE);
}

export function inputError(message) {
  return new CliError('INVALID_INPUT', message, CLI_EXIT_CODES.USAGE);
}

export function failureError(code, message) {
  return new CliError(code, message, CLI_EXIT_CODES.ERROR);
}

export function formatError(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') {
    const code = typeof error.code === 'string' && error.code.length > 0 ? error.code : 'ERROR';
    return { code, message: error.message };
  }
  return { code: 'ERROR', message: String(error) };
}
