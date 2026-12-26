#!/usr/bin/env node
import { defaultCliIo, runCli } from "./index.js";

const exitCode = await runCli(process.argv.slice(2), defaultCliIo);
process.exitCode = exitCode;
