// docker exec <worker container> macros reseed off
import { reseedCommand } from "../sync/commands.ts";

process.exitCode = reseedCommand(process.argv.slice(2), { err: (line) => console.error(line) });
