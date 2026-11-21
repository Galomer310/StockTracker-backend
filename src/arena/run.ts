/* Runs the Arena once, outside the server's timer:
     npx ts-node --transpile-only src/arena/run.ts
   Opens the current season if there is none, closes a finished one, measures
   and draws today's Discover picks. Safe to repeat. */
import pool from "../config/db";
import { runArena } from "./service";

runArena()
  .then((season) => console.log(`[arena] run complete${season ? `: season ${season}` : ""}`))
  .catch((error) => {
    console.error("[arena] run failed:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
