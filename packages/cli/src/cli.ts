#!/usr/bin/env node
import { runCliCommand } from "./commands.ts";

const exitCode = await runCliCommand(process.argv.slice(2));
process.exitCode = exitCode;
