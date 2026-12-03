-- Laurence D2C Founder Briefing Agent: MySQL schema
-- Compatible with MySQL 8, TiDB Cloud Serverless, Aiven for MySQL and MariaDB 10.5+.
-- The backend also runs this automatically (CREATE TABLE IF NOT EXISTS) on first use.

CREATE TABLE IF NOT EXISTS briefs (
  id               INT AUTO_INCREMENT PRIMARY KEY,
  slug             VARCHAR(120) NOT NULL UNIQUE,
  brand_name       VARCHAR(255) NOT NULL,
  domain           VARCHAR(255) NOT NULL,
  raw_signals      JSON NOT NULL,
  brief_data       JSON NOT NULL,           -- {} until the optional LLM brief is generated
  collection_mode  VARCHAR(50)  NOT NULL DEFAULT 'local_full',
  created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
