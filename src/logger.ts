import winston from "winston";
import { format } from "date-fns-tz";
import { LOG_TZ } from "./config.ts";

const timezoned = () => {
  return format(new Date(), "yyyy-MM-dd HH:mm:ss", { timeZone: LOG_TZ });
};

export const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(
    winston.format.printf(info => `${timezoned()} [${info.level.toUpperCase()}]: ${info.message}`)
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: "app.log" })
  ]
});