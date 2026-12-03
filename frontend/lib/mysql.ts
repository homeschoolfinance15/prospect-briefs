import "server-only";

import { existsSync, readFileSync } from "node:fs";
import mysql, { type Pool, type PoolOptions, type RowDataPacket } from "mysql2/promise";

const CLOUD_TLS_HOSTS = ["tidbcloud.com", "aivencloud.com", "psdb.cloud", "rds.amazonaws.com", "azure.com"];

/** Parse MYSQL_URL into mysql2 options; TLS rules mirror backend/db.py. */
export function poolOptionsFromUrl(raw: string): PoolOptions {
  const u = new URL(raw);
  if (!u.protocol.startsWith("mysql")) throw new Error("MYSQL_URL must start with mysql://");
  const params = new Map([...u.searchParams.entries()].map(([k, v]) => [k.toLowerCase(), v]));
  const sslMode = (params.get("ssl-mode") ?? params.get("ssl_mode") ?? params.get("sslmode") ?? "").toUpperCase();
  const sslFlag = (params.get("ssl") ?? params.get("tls") ?? "").toLowerCase();
  let wantTls =
    ["1", "true", "yes", "on", "required"].includes(sslFlag) ||
    ["REQUIRED", "VERIFY_CA", "VERIFY_IDENTITY", "PREFERRED"].includes(sslMode) ||
    (params.get("sslaccept") ?? "").toLowerCase() === "strict" ||
    CLOUD_TLS_HOSTS.some((h) => u.hostname.endsWith(h));
  if (["0", "false", "no", "off"].includes(sslFlag) || sslMode === "DISABLED") wantTls = false;

  let ssl: PoolOptions["ssl"];
  if (wantTls) {
    const caEnv = (process.env.MYSQL_SSL_CA ?? "").trim();
    const ca = caEnv.startsWith("-----BEGIN") ? caEnv : caEnv && existsSync(caEnv) ? readFileSync(caEnv, "utf8") : undefined;
    ssl = {
      minVersion: "TLSv1.2",
      // ssl-mode=REQUIRED without a CA = encrypt without verification (MySQL client semantics).
      rejectUnauthorized: !(["REQUIRED", "PREFERRED"].includes(sslMode) && !ca),
      ...(ca ? { ca } : {}),
    };
  }

  return {
    host: u.hostname,
    port: u.port ? Number(u.port) : 3306,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, "")) || undefined,
    ssl,
    timezone: "Z",
    connectionLimit: 3,
    connectTimeout: 10_000,
    enableKeepAlive: true,
  };
}

const globalForPool = globalThis as unknown as { __briefPool?: Pool };

export function getPool(): Pool | null {
  const url = process.env.MYSQL_URL?.trim();
  if (!url) return null;
  if (!globalForPool.__briefPool) {
    const pool = mysql.createPool(poolOptionsFromUrl(url));
    // TIMESTAMP columns are converted to the session time zone; pin it to UTC.
    pool.pool.on("connection", (conn) => {
      conn.query("SET time_zone = '+00:00'");
    });
    globalForPool.__briefPool = pool;
  }
  return globalForPool.__briefPool;
}

export async function query<T extends RowDataPacket>(sql: string, params: unknown[] = []): Promise<T[]> {
  const pool = getPool();
  if (!pool) throw new Error("MYSQL_URL is not set");
  const [rows] = await pool.query<T[]>(sql, params);
  return rows;
}

/** MySQL returns JSON columns parsed; MariaDB/TiDB variants may return strings. Normalise both. */
export function parseJsonish<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    if (value === "null") return null;
    try {
      return JSON.parse(value) as T;
    } catch {
      return value as unknown as T;
    }
  }
  if (Buffer.isBuffer(value)) return parseJsonish<T>(value.toString("utf8"));
  return value as T;
}
