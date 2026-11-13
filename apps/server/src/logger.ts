import pino, { type LoggerOptions } from "pino";

import type { AppConfig } from "./config.js";

export function createLogger(config: AppConfig) {
  const options: LoggerOptions = {
    level: config.LOG_LEVEL,
    redact: {
      censor: "[REDACTED]",
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "password",
        "*.password",
        "*.credential",
        "*.credentialSecret",
        "*.apiKey",
        "*.token"
      ]
    }
  };
  return pino(
    config.APP_ENV === "development"
      ? {
          ...options,
          transport: {
            target: "pino-pretty",
            options: { colorize: true, translateTime: "SYS:standard" }
          }
        }
      : options
  );
}
