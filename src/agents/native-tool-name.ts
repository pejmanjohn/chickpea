/** Early submission and the mounted catalog must agree on the name the CLI
 * sees. Use the position in the final catalog so equal truncated names stay
 * distinct. Both engines reserve cp_ for these generated aliases. */
export function nativeToolName(name: string, index: number, reserved: RegExp): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(name) && !reserved.test(name)) return name;
  return ('cp_' + index + '_' + name.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64);
}
