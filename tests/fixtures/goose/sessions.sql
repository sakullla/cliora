CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, session_type TEXT, working_dir TEXT,
    created_at TIMESTAMP, updated_at TIMESTAMP, model_config_json TEXT, accumulated_input_tokens INTEGER,
    accumulated_output_tokens INTEGER, accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER, accumulated_cost REAL);
CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, created_timestamp INTEGER, content_json TEXT, metadata_json TEXT);
CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY, session_id TEXT, created_timestamp INTEGER, model TEXT, input_tokens INTEGER,
    output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, cost_source TEXT);
INSERT INTO sessions VALUES ('fixture_goose','Example','acp','/workspace','2026-12-01 00:00:00','2026-12-01 00:00:10','{"model_name":"model-a"}',100,12,8,0,0.2);
INSERT INTO messages VALUES
    (1,'fixture_goose','user',1796083201,'[{"type":"text","text":"List files"}]',NULL),
    (2,'fixture_goose','assistant',1796083202,'[{"type":"text","text":"private"}]','{"userVisible":false}'),
    (3,'fixture_goose','assistant',1796083203,'[{"type":"text","text":"Done"},{"type":"thinking","text":"private"}]','{}');
INSERT INTO usage_ledger VALUES (1,'fixture_goose',1796083203,'model-a',100,12,8,0,0.2,'provider_reported');
