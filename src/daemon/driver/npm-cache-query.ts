import { npmCacheDir } from "./npm-config.ts";

process.stdout.write(JSON.stringify({ cache: npmCacheDir(process.env, process.cwd()) ?? null }));
