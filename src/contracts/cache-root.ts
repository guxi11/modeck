import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// The one place that decides where modeck keeps disposable caches. Everything under it is advisory: deleting the
// directory, or setting MODECK_NO_CACHE=1, only costs time. null = caching is off (or the configured path is unusable).
export const cacheRoot = (): string | null => {
  if (process.env.MODECK_NO_CACHE === "1") return null;
  const base = process.env.MODECK_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "modeck");
  return isAbsolute(base) ? base : null;
};
