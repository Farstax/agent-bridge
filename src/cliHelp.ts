/** Recognise standalone help, not a positional value or option value. */
export function requestsCliHelp(args: readonly string[], subcommands: readonly string[] = []): boolean {
  const help = (value: string | undefined): boolean => value === "--help" || value === "-h";
  return (args.length === 1 && help(args[0]))
    || (args.length === 2 && subcommands.includes(args[0]) && help(args[1]));
}
