use serde_json::{json, Value};

use crate::{host_call, now_unix, text_of, val_i64, val_u64};

fn db_prefix() -> Result<String, String> {
    let p = host_call("db.prefix", &json!({}))?;
    Ok(p.as_str().unwrap_or("ls_").to_string())
}

fn table(prefix: &str, suffix: &str) -> String {
    format!("{}usdfan_cinema_{}", prefix, suffix)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub fn ensure_tables() -> Result<(), String> {
    let prefix = db_prefix()?;

    let ddl_records = format!(
        "CREATE TABLE IF NOT EXISTS `{}` (
            `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            `user_id` BIGINT UNSIGNED NOT NULL,
            `source_key` VARCHAR(64) NOT NULL,
            `vod_id` VARCHAR(96) NOT NULL,
            `title` VARCHAR(255) NOT NULL,
            `poster` VARCHAR(512) NOT NULL DEFAULT '',
            `year` VARCHAR(16) NOT NULL DEFAULT '',
            `douban_id` VARCHAR(32) NOT NULL DEFAULT '',
            `episode_index` INT UNSIGNED NOT NULL DEFAULT 0,
            `episode_name` VARCHAR(128) NOT NULL DEFAULT '',
            `total_episodes` INT UNSIGNED NOT NULL DEFAULT 1,
            `position_sec` INT UNSIGNED NOT NULL DEFAULT 0,
            `duration_sec` INT UNSIGNED NOT NULL DEFAULT 0,
            `updated_at` BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY (`id`),
            UNIQUE KEY `uk_user_vod` (`user_id`, `source_key`, `vod_id`),
            KEY `idx_user_updated` (`user_id`, `updated_at`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        table(&prefix, "records")
    );

    let ddl_favorites = format!(
        "CREATE TABLE IF NOT EXISTS `{}` (
            `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            `user_id` BIGINT UNSIGNED NOT NULL,
            `source_key` VARCHAR(64) NOT NULL,
            `vod_id` VARCHAR(96) NOT NULL,
            `title` VARCHAR(255) NOT NULL,
            `poster` VARCHAR(512) NOT NULL DEFAULT '',
            `year` VARCHAR(16) NOT NULL DEFAULT '',
            `douban_id` VARCHAR(32) NOT NULL DEFAULT '',
            `remarks` VARCHAR(128) NOT NULL DEFAULT '',
            `created_at` BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY (`id`),
            UNIQUE KEY `uk_user_fav` (`user_id`, `source_key`, `vod_id`),
            KEY `idx_user_created` (`user_id`, `created_at`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        table(&prefix, "favorites")
    );

    let ddl_skips = format!(
        "CREATE TABLE IF NOT EXISTS `{}` (
            `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            `user_id` BIGINT UNSIGNED NOT NULL,
            `series_key` VARCHAR(160) NOT NULL,
            `enabled` TINYINT(1) NOT NULL DEFAULT 1,
            `intro_sec` INT UNSIGNED NOT NULL DEFAULT 0,
            `outro_sec` INT UNSIGNED NOT NULL DEFAULT 0,
            `updated_at` BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY (`id`),
            UNIQUE KEY `uk_user_series` (`user_id`, `series_key`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        table(&prefix, "skip_configs")
    );

    let ddl_history = format!(
        "CREATE TABLE IF NOT EXISTS `{}` (
            `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            `user_id` BIGINT UNSIGNED NOT NULL,
            `keyword` VARCHAR(128) NOT NULL,
            `updated_at` BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY (`id`),
            UNIQUE KEY `uk_user_kw` (`user_id`, `keyword`),
            KEY `idx_user_updated` (`user_id`, `updated_at`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        table(&prefix, "search_history")
    );

    for sql in [ddl_records, ddl_favorites, ddl_skips, ddl_history] {
        host_call("db.execute", &json!({ "sql": sql, "params": [] }))?;
    }
    Ok(())
}

// ============================================================================
// Watch Records (Continue Watching / Progress Sync)
// ============================================================================

pub fn list_records(user_id: u64, limit: u64) -> Result<Vec<Value>, String> {
    let prefix = db_prefix()?;
    let safe_limit = limit.clamp(1, 100);
    let sql = format!(
        "SELECT source_key, vod_id, title, poster, year, douban_id, episode_index, episode_name, total_episodes, position_sec, duration_sec, updated_at \
         FROM `{}` WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?",
        table(&prefix, "records")
    );
    let rows = host_call("db.query", &json!({ "sql": sql, "params": [user_id, safe_limit] }))?;
    let list = rows
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|r| {
            let pos = val_u64(&r["position_sec"]);
            let dur = val_u64(&r["duration_sec"]);
            let pct = if dur > 0 { ((pos.min(dur) * 100) / dur).min(100) } else { 0 };
            json!({
                "source": text_of(&r["source_key"], ""),
                "id": text_of(&r["vod_id"], ""),
                "title": text_of(&r["title"], ""),
                "poster": text_of(&r["poster"], ""),
                "year": text_of(&r["year"], ""),
                "douban_id": text_of(&r["douban_id"], ""),
                "episode_index": val_u64(&r["episode_index"]),
                "episode_name": text_of(&r["episode_name"], ""),
                "total_episodes": val_u64(&r["total_episodes"]).max(1),
                "position_sec": pos,
                "duration_sec": dur,
                "progress_pct": pct,
                "updated_at": val_i64(&r["updated_at"])
            })
        })
        .collect();
    Ok(list)
}

pub fn save_record(user_id: u64, params: &Value) -> Result<Value, String> {
    let source = truncate_chars(&text_of(&params["source"], ""), 64);
    let vod_id = truncate_chars(&text_of(&params["id"], ""), 96);
    let title = truncate_chars(&text_of(&params["title"], ""), 250);
    if source.is_empty() || vod_id.is_empty() || title.is_empty() {
        return Err("缺少影片标识参数".to_string());
    }
    let poster = truncate_chars(&text_of(&params["poster"], ""), 500);
    let year = truncate_chars(&text_of(&params["year"], ""), 16);
    let douban_id = truncate_chars(&text_of(&params["douban_id"], ""), 32);
    let episode_index = val_u64(&params["episode_index"]);
    let episode_name = truncate_chars(&text_of(&params["episode_name"], ""), 120);
    let total_episodes = val_u64(&params["total_episodes"]).max(1);
    let position_sec = val_u64(&params["position_sec"]);
    let duration_sec = val_u64(&params["duration_sec"]);
    let now = now_unix();

    let prefix = db_prefix()?;
    let tbl = table(&prefix, "records");
    let sql = format!(
        "INSERT INTO `{}` \
         (user_id, source_key, vod_id, title, poster, year, douban_id, episode_index, episode_name, total_episodes, position_sec, duration_sec, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON DUPLICATE KEY UPDATE \
           title = VALUES(title), \
           poster = IF(VALUES(poster) <> '', VALUES(poster), poster), \
           year = IF(VALUES(year) <> '', VALUES(year), year), \
           douban_id = IF(VALUES(douban_id) <> '', VALUES(douban_id), douban_id), \
           episode_index = VALUES(episode_index), \
           episode_name = VALUES(episode_name), \
           total_episodes = VALUES(total_episodes), \
           position_sec = VALUES(position_sec), \
           duration_sec = VALUES(duration_sec), \
           updated_at = VALUES(updated_at)",
        tbl
    );
    host_call(
        "db.execute",
        &json!({
            "sql": sql,
            "params": [
                user_id, source, vod_id, title, poster, year, douban_id,
                episode_index, episode_name, total_episodes, position_sec, duration_sec, now
            ]
        }),
    )?;

    Ok(json!({ "saved": true, "updated_at": now }))
}

pub fn delete_record(user_id: u64, source: &str, vod_id: &str) -> Result<Value, String> {
    let prefix = db_prefix()?;
    let sql = format!(
        "DELETE FROM `{}` WHERE user_id = ? AND source_key = ? AND vod_id = ?",
        table(&prefix, "records")
    );
    host_call("db.execute", &json!({ "sql": sql, "params": [user_id, source, vod_id] }))?;
    Ok(json!({ "deleted": true }))
}

pub fn clear_records(user_id: u64) -> Result<Value, String> {
    let prefix = db_prefix()?;
    let sql = format!("DELETE FROM `{}` WHERE user_id = ?", table(&prefix, "records"));
    host_call("db.execute", &json!({ "sql": sql, "params": [user_id] }))?;
    Ok(json!({ "cleared": true }))
}

// ============================================================================
// Favorites / Watchlist
// ============================================================================

pub fn list_favorites(user_id: u64, limit: u64) -> Result<Vec<Value>, String> {
    let prefix = db_prefix()?;
    let safe_limit = limit.clamp(1, 200);
    let sql = format!(
        "SELECT source_key, vod_id, title, poster, year, douban_id, remarks, created_at \
         FROM `{}` WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
        table(&prefix, "favorites")
    );
    let rows = host_call("db.query", &json!({ "sql": sql, "params": [user_id, safe_limit] }))?;
    let list = rows
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|r| {
            json!({
                "source": text_of(&r["source_key"], ""),
                "id": text_of(&r["vod_id"], ""),
                "title": text_of(&r["title"], ""),
                "poster": text_of(&r["poster"], ""),
                "year": text_of(&r["year"], ""),
                "douban_id": text_of(&r["douban_id"], ""),
                "remarks": text_of(&r["remarks"], ""),
                "created_at": val_i64(&r["created_at"])
            })
        })
        .collect();
    Ok(list)
}

pub fn is_favorited(user_id: u64, source: &str, vod_id: &str) -> bool {
    let Ok(prefix) = db_prefix() else {
        return false;
    };
    let sql = format!(
        "SELECT id FROM `{}` WHERE user_id = ? AND source_key = ? AND vod_id = ? LIMIT 1",
        table(&prefix, "favorites")
    );
    host_call("db.query", &json!({ "sql": sql, "params": [user_id, source, vod_id] }))
        .ok()
        .and_then(|v| v.as_array().map(|a| !a.is_empty()))
        .unwrap_or(false)
}

pub fn toggle_favorite(user_id: u64, params: &Value) -> Result<Value, String> {
    let source = truncate_chars(&text_of(&params["source"], ""), 64);
    let vod_id = truncate_chars(&text_of(&params["id"], ""), 96);
    if source.is_empty() || vod_id.is_empty() {
        return Err("缺少影片标识参数".to_string());
    }
    let prefix = db_prefix()?;
    let tbl = table(&prefix, "favorites");

    if is_favorited(user_id, &source, &vod_id) {
        let sql = format!(
            "DELETE FROM `{}` WHERE user_id = ? AND source_key = ? AND vod_id = ?",
            tbl
        );
        host_call("db.execute", &json!({ "sql": sql, "params": [user_id, source, vod_id] }))?;
        return Ok(json!({ "favorited": false }));
    }

    let title = truncate_chars(&text_of(&params["title"], "未命名影片"), 250);
    let poster = truncate_chars(&text_of(&params["poster"], ""), 500);
    let year = truncate_chars(&text_of(&params["year"], ""), 16);
    let douban_id = truncate_chars(&text_of(&params["douban_id"], ""), 32);
    let remarks = truncate_chars(&text_of(&params["remarks"], ""), 120);
    let now = now_unix();

    let sql = format!(
        "INSERT INTO `{}` (user_id, source_key, vod_id, title, poster, year, douban_id, remarks, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON DUPLICATE KEY UPDATE title = VALUES(title), poster = VALUES(poster), created_at = VALUES(created_at)",
        tbl
    );
    host_call(
        "db.execute",
        &json!({
            "sql": sql,
            "params": [user_id, source, vod_id, title, poster, year, douban_id, remarks, now]
        }),
    )?;
    Ok(json!({ "favorited": true }))
}

// ============================================================================
// Intro / Outro Skip Configs
// ============================================================================

pub fn get_skip_config(user_id: u64, series_key: &str) -> Result<Value, String> {
    let key = truncate_chars(series_key.trim(), 160);
    if key.is_empty() {
        return Ok(json!({ "enabled": false, "intro_sec": 0, "outro_sec": 0 }));
    }
    let prefix = db_prefix()?;
    let sql = format!(
        "SELECT enabled, intro_sec, outro_sec FROM `{}` WHERE user_id = ? AND series_key = ? LIMIT 1",
        table(&prefix, "skip_configs")
    );
    let rows = host_call("db.query", &json!({ "sql": sql, "params": [user_id, key] }))?;
    if let Some(row) = rows.as_array().and_then(|a| a.first()) {
        return Ok(json!({
            "enabled": val_u64(&row["enabled"]) != 0,
            "intro_sec": val_u64(&row["intro_sec"]),
            "outro_sec": val_u64(&row["outro_sec"])
        }));
    }
    Ok(json!({ "enabled": false, "intro_sec": 0, "outro_sec": 0 }))
}

pub fn save_skip_config(user_id: u64, params: &Value) -> Result<Value, String> {
    let key = truncate_chars(&text_of(&params["series_key"], ""), 160);
    if key.is_empty() {
        return Err("缺少剧集标识".to_string());
    }
    let enabled = crate::flag_of(&params["enabled"], true);
    let intro_sec = val_u64(&params["intro_sec"]).min(1800);
    let outro_sec = val_u64(&params["outro_sec"]).min(1800);
    let now = now_unix();

    let prefix = db_prefix()?;
    let tbl = table(&prefix, "skip_configs");
    if !enabled && intro_sec == 0 && outro_sec == 0 {
        let sql = format!("DELETE FROM `{}` WHERE user_id = ? AND series_key = ?", tbl);
        host_call("db.execute", &json!({ "sql": sql, "params": [user_id, key] }))?;
        return Ok(json!({ "enabled": false, "intro_sec": 0, "outro_sec": 0 }));
    }

    let sql = format!(
        "INSERT INTO `{}` (user_id, series_key, enabled, intro_sec, outro_sec, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?) \
         ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), intro_sec = VALUES(intro_sec), outro_sec = VALUES(outro_sec), updated_at = VALUES(updated_at)",
        tbl
    );
    host_call(
        "db.execute",
        &json!({
            "sql": sql,
            "params": [user_id, key, if enabled { 1 } else { 0 }, intro_sec, outro_sec, now]
        }),
    )?;
    Ok(json!({
        "enabled": enabled,
        "intro_sec": intro_sec,
        "outro_sec": outro_sec
    }))
}

// ============================================================================
// Search History (latest 20 per user)
// ============================================================================

pub fn list_search_history(user_id: u64) -> Result<Vec<String>, String> {
    let prefix = db_prefix()?;
    let sql = format!(
        "SELECT keyword FROM `{}` WHERE user_id = ? ORDER BY updated_at DESC LIMIT 20",
        table(&prefix, "search_history")
    );
    let rows = host_call("db.query", &json!({ "sql": sql, "params": [user_id] }))?;
    let list = rows
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|r| {
            let kw = text_of(&r["keyword"], "");
            if kw.is_empty() { None } else { Some(kw) }
        })
        .collect();
    Ok(list)
}

pub fn add_search_history(user_id: u64, keyword: &str) -> Result<Vec<String>, String> {
    let kw = truncate_chars(keyword.trim(), 120);
    if kw.is_empty() {
        return list_search_history(user_id);
    }
    let now = now_unix();
    let prefix = db_prefix()?;
    let tbl = table(&prefix, "search_history");
    let sql = format!(
        "INSERT INTO `{}` (user_id, keyword, updated_at) VALUES (?, ?, ?) \
         ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at)",
        tbl
    );
    host_call("db.execute", &json!({ "sql": sql, "params": [user_id, kw, now] }))?;

    // 保留最近 20 条，清理旧记录
    let prune_sql = format!(
        "DELETE FROM `{}` WHERE user_id = ? AND id NOT IN \
         (SELECT id FROM (SELECT id FROM `{}` WHERE user_id = ? ORDER BY updated_at DESC LIMIT 20) AS t)",
        tbl, tbl
    );
    let _ = host_call("db.execute", &json!({ "sql": prune_sql, "params": [user_id, user_id] }));

    list_search_history(user_id)
}

pub fn delete_search_history(user_id: u64, keyword: &str) -> Result<Vec<String>, String> {
    let kw = keyword.trim();
    if !kw.is_empty() {
        let prefix = db_prefix()?;
        let sql = format!(
            "DELETE FROM `{}` WHERE user_id = ? AND keyword = ?",
            table(&prefix, "search_history")
        );
        host_call("db.execute", &json!({ "sql": sql, "params": [user_id, kw] }))?;
    }
    list_search_history(user_id)
}

pub fn clear_search_history(user_id: u64) -> Result<Value, String> {
    let prefix = db_prefix()?;
    let sql = format!(
        "DELETE FROM `{}` WHERE user_id = ?",
        table(&prefix, "search_history")
    );
    host_call("db.execute", &json!({ "sql": sql, "params": [user_id] }))?;
    Ok(json!({ "cleared": true }))
}
