import { EXIT } from "./cli-result.js";
import { main } from "./cli.js";

/**
 * Entry of the `dzup-acp` program, and only of the program: the `bin` build (`tsup.config.ts`) bundles this file.
 * The library (`@dzupagent/agent-adapters/acp`) never imports it, so a host that bundles the library into its own
 * single file does not start the command line program by accident.
 */
// A closed pipe must not turn a finished run into exit code 1.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
    // A leftover handle must not keep a finished run alive.
    setTimeout(() => process.exit(code), 2000).unref();
  },
  () => {
    process.exitCode = EXIT.failed;
    setTimeout(() => process.exit(EXIT.failed), 2000).unref();
  },
);
