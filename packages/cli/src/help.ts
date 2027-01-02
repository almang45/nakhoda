const isHelp = (a: string | undefined): boolean => a === "-h" || a === "--help";

/**
 * True for `nakhoda`, `nakhoda --help` and `nakhoda <cmd> --help`. Only the first two slots are checked:
 * later ones are free text for send/notify/new/report, and `new --help` used to spawn a workspace.
 */
export function wantsHelp(argv: string[]): boolean {
  return argv.length === 0 || isHelp(argv[0]) || isHelp(argv[1]);
}
