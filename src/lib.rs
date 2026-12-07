pub mod adfilter;
pub mod config;
pub mod db;
pub mod douban;
pub mod vod;

use serde_json::{json, Value};

pub const MODULE_ID: &str = "usdfan-pc-page-cinema";

#[cfg(target_arch = "wasm32")]
mod wasm_entry {
    wit_bindgen::generate!({ path: "wit", world: "runtime" });

    struct Module;

    impl exports::lightsns::module::guest::Guest for Module {
        fn handle(event: String, input: String) -> Result<String, String> {
            super::handle_event(&event, &input)
        }
    }

    export!(Module);

    pub fn raw_host_call(operation: &str, input: &str) -> Result<String, String> {
        lightsns::module::host::call(operation, input)
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn host_call(operation: &str, _input: &Value) -> Result<Value, String> {
    Err(format!("Host unavailable on native test target: {}", operation))
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn host_call(operation: &str, input: &Value) -> Result<Value, String> {
    let raw = wasm_entry::raw_host_call(operation, &input.to_string())?;
    let env: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if env["ok"].as_bool() == Some(true) {
        Ok(env.get("data").cloned().unwrap_or(Value::Null))
    } else {
        let code = env["code"].as_str().unwrap_or("INTERNAL");
        let msg = env["message"].as_str().unwrap_or("操作失败");
        Err(format!("{}: {}", code, msg))
    }
}

pub fn handle_event(event: &str, raw_input: &str) -> Result<String, String> {
    let input: Value = if raw_input.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(raw_input).map_err(|e| format!("入参 JSON 解析失败：{}", e))?
    };
    let out = dispatch(event, &input)?;
    serde_json::to_string(&out).map_err(|e| format!("出参 JSON 序列化失败：{}", e))
}

fn dispatch(event: &str, input: &Value) -> Result<Value, String> {
    match event {
        "install" | "update" | "enable" => {
            db::ensure_tables()?;
            Ok(Value::Null)
        }
        "disable" | "uninstall" => Ok(Value::Null),
        "bootstrap" => action_bootstrap(input),
        "douban_home" => {
            require_login(input)?;
            let cfg = config::load_config();
            Ok(douban::fetch_home(&cfg))
        }
        "douban_list" => {
            require_login(input)?;
            let cfg = config::load_config();
            douban::fetch_list(&cfg, &input["params"])
        }
        "library_list" => {
            require_login(input)?;
            let cfg = config::load_config();
            let p = &input["params"];
            let source = text_of(&p["source"], "");
            let type_id = text_of(&p["type_id"], "");
            let page = val_u64(&p["page"]).max(1);
            vod::fetch_library(&cfg, &source, &type_id, page)
        }
        "search_one" => {
            require_login(input)?;
            let cfg = config::load_config();
            let p = &input["params"];
            let source = text_of(&p["source"], "");
            let q = text_of(&p["q"], "");
            let page = val_u64(&p["page"]).max(1);
            vod::search_one(&cfg, &source, &q, page)
        }
        "detail" => {
            let uid = require_login(input)?;
            let cfg = config::load_config();
            let p = &input["params"];
            let source = text_of(&p["source"], "");
            let id = text_of(&p["id"], "");
            let mut item = vod::fetch_detail(&cfg, &source, &id)?;
            let series_key = format!("{}:{}", source, id);
            item["favorited"] = Value::Bool(db::is_favorited(uid, &source, &id));
            item["skip_config"] = db::get_skip_config(uid, &series_key)
                .unwrap_or_else(|_| json!({ "enabled": false, "intro_sec": 0, "outro_sec": 0 }));
            Ok(item)
        }
        "m3u8_clean" => {
            require_login(input)?;
            let cfg = config::load_config();
            if !cfg.backend_clean {
                return Err("站点已关闭后端 M3U8 文本清洗代理".to_string());
            }
            let p = &input["params"];
            let url = text_of(&p["url"], "");
            let mode = text_of(&p["mode"], &cfg.adblock_mode);
            adfilter::fetch_and_clean_m3u8(&url, &mode)
        }
        "poster_proxy" => {
            require_login(input)?;
            let url = text_of(&input["params"]["url"], "");
            douban::proxy_poster(&url)
        }
        "records_list" => {
            let uid = require_login(input)?;
            let raw_limit = val_u64(&input["params"]["limit"]);
            let limit = if raw_limit == 0 { 40 } else { raw_limit.clamp(1, 100) };
            let items = db::list_records(uid, limit)?;
            Ok(json!({ "items": items }))
        }
        "record_save" => {
            let uid = require_login(input)?;
            db::save_record(uid, &input["params"])
        }
        "record_delete" => {
            let uid = require_login(input)?;
            let source = text_of(&input["params"]["source"], "");
            let id = text_of(&input["params"]["id"], "");
            db::delete_record(uid, &source, &id)
        }
        "records_clear" => {
            let uid = require_login(input)?;
            db::clear_records(uid)
        }
        "favorites_list" => {
            let uid = require_login(input)?;
            let limit = val_u64(&input["params"]["limit"]);
            let items = db::list_favorites(uid, if limit == 0 { 100 } else { limit })?;
            Ok(json!({ "items": items }))
        }
        "favorite_toggle" => {
            let uid = require_login(input)?;
            db::toggle_favorite(uid, &input["params"])
        }
        "skip_get" => {
            let uid = require_login(input)?;
            let series_key = text_of(&input["params"]["series_key"], "");
            db::get_skip_config(uid, &series_key)
        }
        "skip_save" => {
            let uid = require_login(input)?;
            db::save_skip_config(uid, &input["params"])
        }
        "history_add" => {
            let uid = require_login(input)?;
            let kw = text_of(&input["params"]["keyword"], "");
            let items = db::add_search_history(uid, &kw)?;
            Ok(json!({ "items": items }))
        }
        "history_delete" => {
            let uid = require_login(input)?;
            let kw = text_of(&input["params"]["keyword"], "");
            let items = db::delete_search_history(uid, &kw)?;
            Ok(json!({ "items": items }))
        }
        "history_clear" => {
            let uid = require_login(input)?;
            db::clear_search_history(uid)
        }
        "source_ping" => {
            require_login(input)?;
            if input["is_admin"].as_bool() != Some(true) {
                return Err("仅站点管理员可执行源健康检测".to_string());
            }
            let cfg = config::load_config();
            let source = text_of(&input["params"]["source"], "");
            vod::ping_source(&cfg, &source)
        }
        other => Err(format!("模块事件不存在：{}", other)),
    }
}

fn require_login(input: &Value) -> Result<u64, String> {
    let uid = val_u64(&input["user_id"]);
    if uid == 0 {
        Err("请先登录账号后再使用影视中心".to_string())
    } else {
        Ok(uid)
    }
}

fn action_bootstrap(input: &Value) -> Result<Value, String> {
    let cfg = config::load_config();
    let site = host_call("site.info", &json!({})).unwrap_or_else(|_| json!({}));
    let site_name = text_of(&site["name"], "");
    let uid = val_u64(&input["user_id"]);
    let is_admin = input["is_admin"].as_bool() == Some(true);

    if uid == 0 {
        return Ok(json!({
            "logged_in": false,
            "is_admin": false,
            "site": { "name": site_name },
            "config": {
                "route": cfg.route,
                "title": cfg.title
            }
        }));
    }

    // 首次进入容错确保数据表已建（兼容手动覆盖更新未触发 install 钩子的场景）
    let _ = db::ensure_tables();

    let records = db::list_records(uid, 12).unwrap_or_default();
    let history = db::list_search_history(uid).unwrap_or_default();

    Ok(json!({
        "logged_in": true,
        "user_id": uid,
        "is_admin": is_admin,
        "site": {
            "name": site_name
        },
        "config": {
            "route": cfg.route,
            "title": cfg.title,
            "default_engine": cfg.default_engine,
            "default_library_source": cfg.default_library_source,
            "adblock_mode": cfg.adblock_mode,
            "backend_clean": cfg.backend_clean,
            "auto_optimize": cfg.auto_optimize,
            "search_timeout_ms": cfg.search_timeout_ms,
            "douban_img_mode": cfg.douban_img_mode,
            "douban_img_proxy": cfg.douban_img_proxy
        },
        "sources": cfg.public_sources_json(),
        "records": records,
        "search_history": history
    }))
}

// ============================================================================
// Common Helpers
// ============================================================================

pub(crate) fn text_of(value: &Value, default: &str) -> String {
    match value.as_str().map(str::trim) {
        Some(text) if !text.is_empty() => text.to_owned(),
        _ => default.to_owned(),
    }
}

pub(crate) fn flag_of(value: &Value, default: bool) -> bool {
    match value {
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_i64() != Some(0),
        Value::String(text) => {
            let t = text.trim();
            if t.is_empty() {
                default
            } else {
                matches!(t.to_ascii_lowercase().as_str(), "1" | "true" | "on" | "yes")
            }
        }
        _ => default,
    }
}

pub(crate) fn val_u64(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_i64().and_then(|n| u64::try_from(n).ok()))
        .or_else(|| v.as_f64().and_then(|f| if f >= 0.0 { Some(f as u64) } else { None }))
        .or_else(|| {
            v.as_str().and_then(|s| {
                let t = s.trim();
                t.parse::<u64>()
                    .ok()
                    .or_else(|| t.split('.').next().and_then(|p| p.parse::<u64>().ok()))
            })
        })
        .unwrap_or(0)
}

pub(crate) fn val_i64(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_u64().and_then(|n| i64::try_from(n).ok()))
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
        .unwrap_or(0)
}

pub(crate) fn clamp_u64(v: &Value, default: u64, min: u64, max: u64) -> u64 {
    if v.is_null() {
        return default;
    }
    let parsed = val_u64(v);
    if parsed == 0 {
        default
    } else {
        parsed.clamp(min, max)
    }
}

pub(crate) fn now_unix() -> i64 {
    host_call("site.info", &json!({}))
        .ok()
        .map(|s| val_i64(&s["now_unix"]))
        .unwrap_or(0)
}

pub(crate) fn cache_get(key: &str) -> Option<String> {
    host_call(
        "cache.command",
        &json!({
            "command": "GET",
            "keys": [key]
        }),
    )
    .ok()
    .and_then(|v| v.as_str().map(str::to_string))
}

pub(crate) fn cache_set(key: &str, value: &str, ttl_secs: u64) {
    let _ = host_call(
        "cache.command",
        &json!({
            "command": "SETEX",
            "keys": [key],
            "args": [ttl_secs, value]
        }),
    );
}

pub(crate) fn is_http_url(raw: &str) -> bool {
    let s = raw.trim();
    s.starts_with("https://") || s.starts_with("http://")
}

pub(crate) fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => {
                out.push('%');
                out.push(hex_digit(b >> 4));
                out.push(hex_digit(b & 0x0f));
            }
        }
    }
    out
}

fn hex_digit(v: u8) -> char {
    match v {
        0..=9 => (b'0' + v) as char,
        10..=15 => (b'A' + (v - 10)) as char,
        _ => '0',
    }
}

/// 将 M3U8 中的相对路径安全解析为基于 `base_url` 的绝对 HTTP(S) URL
pub(crate) fn url_resolve(base_url: &str, target: &str) -> String {
    let t = target.trim();
    if t.is_empty() {
        return String::new();
    }
    if is_http_url(t) {
        return t.to_string();
    }
    let base = base_url.trim();
    let (scheme, rest) = if let Some(r) = base.strip_prefix("https://") {
        ("https://", r)
    } else if let Some(r) = base.strip_prefix("http://") {
        ("http://", r)
    } else {
        return t.to_string();
    };

    if t.starts_with("//") {
        return format!("{}{}", scheme.trim_end_matches("//"), t);
    }

    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };

    if t.starts_with('/') {
        return format!("{}{}{}", scheme, authority, t);
    }

    let path_only = path_and_query
        .split('?')
        .next()
        .unwrap_or("/")
        .split('#')
        .next()
        .unwrap_or("/");
    let dir = match path_only.rfind('/') {
        Some(idx) => &path_only[..=idx],
        None => "/",
    };

    let joined = format!("{}{}", dir, t);
    let normalized = normalize_dot_segments(&joined);
    format!("{}{}{}", scheme, authority, normalized)
}

fn normalize_dot_segments(path: &str) -> String {
    let (clean_path, suffix) = match path.find(|c| c == '?' || c == '#') {
        Some(idx) => (&path[..idx], &path[idx..]),
        None => (path, ""),
    };
    let mut stack: Vec<&str> = Vec::new();
    for seg in clean_path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            s => stack.push(s),
        }
    }
    format!("/{}{}", stack.join("/"), suffix)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_and_root_m3u8_urls() {
        let base = "https://lzv34.com/20261205/16996_e208a2ca/2000k/hls/index.m3u8";
        assert_eq!(
            url_resolve(base, "4ba8a87f075000074.ts"),
            "https://lzv34.com/20261205/16996_e208a2ca/2000k/hls/4ba8a87f075000074.ts"
        );
        assert_eq!(
            url_resolve(base, "/20261003/84/ad.ts"),
            "https://lzv34.com/20261003/84/ad.ts"
        );
        assert_eq!(
            url_resolve(base, "../key/enc.key?v=1"),
            "https://lzv34.com/20261205/16996_e208a2ca/2000k/key/enc.key?v=1"
        );
        assert_eq!(
            url_resolve(base, "//cdn.other.com/x.ts"),
            "https://cdn.other.com/x.ts"
        );
    }

    #[test]
    fn encodes_utf8_query_safely() {
        assert_eq!(url_encode("热门"), "%E7%83%AD%E9%97%A8");
        assert_eq!(url_encode("a b"), "a%20b");
    }
}
