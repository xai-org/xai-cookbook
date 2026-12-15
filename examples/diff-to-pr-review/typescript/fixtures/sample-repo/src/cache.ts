export type CacheHeaderOptions = {
  maxAgeSec: number;
  staleWhileRevalidateSec?: number;
  isPrivate?: boolean;
  immutable?: boolean;
};

export function buildCacheControl(options: CacheHeaderOptions): string {
  const directives: string[] = [options.isPrivate ? "private" : "public"];
  directives.push(`max-age=${Math.trunc(options.maxAgeSec)}`);

  if (options.staleWhileRevalidateSec !== undefined && options.staleWhileRevalidateSec > 0) {
    directives.push(`stale-while-revalidate=${Math.trunc(options.staleWhileRevalidateSec)}`);
  }

  if (options.immutable) {
    directives.push("immutable");
  }

  return directives.join(", ");
}
