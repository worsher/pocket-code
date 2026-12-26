/** POSIX single-quote escaping: neutralizes $(), backticks, $VAR, globs, spaces, and quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
