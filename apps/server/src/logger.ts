import pino, { type Logger } from "pino";

export function createLogger(level: string, destination: "stdout" | "stderr" = "stdout"): Logger {
  return pino(
    {
      level,
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", "secret", "token", "password"],
        censor: "[REDACTED]"
      }
    },
    destination === "stderr" ? pino.destination(2) : undefined
  );
}
