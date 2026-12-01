import { npmCacheDir } from "./npm-config.ts";

const cache = await npmCacheDir(process.argv[2]!, process.env);
process.stdout.write(JSON.stringify({ cache: cache ?? null }));
