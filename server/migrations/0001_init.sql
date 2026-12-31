-- W0-B 基础迁移元数据：仅登记骨架阶段标记，不包含任何财务、账户或业务表。
CREATE TABLE app_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

INSERT INTO app_metadata (key, value) VALUES ('skeleton_stage', 'w0-b');
