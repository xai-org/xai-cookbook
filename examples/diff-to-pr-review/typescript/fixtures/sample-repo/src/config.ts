export type AppConfig = {
  sessionSecret: string | undefined;
  allowedOrigins: readonly string[];
  defaultCacheMaxAgeSec: number;
};

export const ALLOWED_REDIRECT_ORIGINS: readonly string[] = [
  "https://app.example.test",
  "https://docs.example.test",
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    sessionSecret: env.SESSION_SECRET,
    allowedOrigins: ALLOWED_REDIRECT_ORIGINS,
    defaultCacheMaxAgeSec: 300,
  };
}
