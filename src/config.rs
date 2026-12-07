use std::collections::{HashMap, HashSet};
use serde_json::{json, Value};

use crate::{cache_get, cache_set, clamp_u64, flag_of, host_call, is_http_url, text_of};

pub const SETTING_KEYS: &[&str] = &[
    "usdfan_cinema_route",
    "usdfan_cinema_platform",
    "usdfan_cinema_title",
    "usdfan_cinema_default_engine",
    "usdfan_cinema_default_library_source",
    "usdfan_cinema_sources",
    // 保留旧版键读取，确保从 v1.0.0 / v1.0.1 升级时平滑兼容
    "usdfan_cinema_builtin_sources",
    "usdfan_cinema_custom_sources",
    "usdfan_cinema_sub_url",
    "usdfan_cinema_extra_json",
    "usdfan_cinema_adblock_mode",
    "usdfan_cinema_backend_clean",
    "usdfan_cinema_auto_optimize",
    "usdfan_cinema_search_timeout_ms",
    "usdfan_cinema_douban_api_proxy",
    "usdfan_cinema_douban_img_mode",
    "usdfan_cinema_douban_img_proxy",
    "usdfan_cinema_content_filter",
    "usdfan_cinema_custom_block_words",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceSite {
    pub key: String,
    pub name: String,
    pub api: String,
    pub builtin: bool,
}

#[derive(Clone, Debug)]
pub struct CinemaConfig {
    pub route: String,
    pub title: String,
    pub default_engine: String,
    pub default_library_source: String,
    pub sources: Vec<SourceSite>,
    pub adblock_mode: String,
    pub backend_clean: bool,
    pub auto_optimize: bool,
    pub search_timeout_ms: u64,
    pub douban_api_proxy: String,
    pub douban_img_mode: String,
    pub douban_img_proxy: String,
    pub content_filter: bool,
    pub block_words: Vec<String>,
}

/// 经实时连通性与 M3U8 可播性验证的公开 MacCMS v10 JSON 源（默认启用前 10 个）
pub const BUILTIN_SOURCES: &[(&str, &str, &str, bool)] = &[
    ("lzzy", "量子资源", "https://cj.lziapi.com/api.php/provide/vod/", true),
    ("snzy", "索尼资源", "https://suoniapi.com/api.php/provide/vod/", true),
    ("zuid", "最大资源", "https://api.zuidapi.com/api.php/provide/vod/", true),
    ("wjzy", "无尽资源", "https://api.wujinapi.me/api.php/provide/vod/", true),
    ("subo", "速播资源", "https://subocaiji.com/api.php/provide/vod/", true),
    ("jszy", "极速资源", "https://jszyapi.com/api.php/provide/vod/", true),
    ("tyys", "天涯资源", "https://tyyszy.com/api.php/provide/vod/", true),
    ("ukzy", "U酷资源", "https://api.ukuapi88.com/api.php/provide/vod/", true),
    ("hnzy", "红牛资源", "https://www.hongniuzy2.com/api.php/provide/vod/", true),
    ("mdzy", "魔都资源", "https://www.mdzyapi.com/api.php/provide/vod/", true),
    ("bfzy", "暴风资源", "https://bfzyapi.com/api.php/provide/vod/", false),
    ("ffzy", "非凡影视", "https://cj.ffzyapi.com/api.php/provide/vod/", false),
];

pub const DEFAULT_YELLOW_WORDS: &[&str] = &[
    "伦理片",
    "倫理片",
    "伦理",
    "理论片",
    "福利",
    "福利片",
    "福利视频",
    "里番动漫",
    "里番",
    "门事件",
    "萝莉少女",
    "制服诱惑",
    "国产传媒",
    "黑丝诱惑",
    "无码",
    "日本无码",
    "有码",
    "日本有码",
    "swag",
    "网红主播",
    "色情片",
    "情色",
    "写真热舞",
    "韩国伦理",
    "日本伦理",
    "港台三级",
    "三级片",
    "电影解说",
    "成人",
    "av",
];

pub fn default_enabled_builtin_keys() -> Vec<String> {
    BUILTIN_SOURCES
        .iter()
        .filter(|(_, _, _, enabled)| *enabled)
        .map(|(k, _, _, _)| (*k).to_string())
        .collect()
}

pub fn normalize_route(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "/cinema".to_string();
    }
    let with_slash = if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{}", trimmed)
    };
    let clean = with_slash.trim_end_matches('/');
    if clean.is_empty() {
        "/cinema".to_string()
    } else {
        clean.to_string()
    }
}

pub fn normalize_api_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !is_http_url(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn sanitize_source_key(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch.to_ascii_lowercase());
            if out.len() >= 48 {
                break;
            }
        }
    }
    out
}

fn parse_string_list(val: &Value) -> Option<Vec<String>> {
    match val {
        Value::Null => None,
        Value::Array(items) => {
            let mut out = Vec::new();
            for item in items {
                if let Some(s) = item.as_str() {
                    let t = s.trim();
                    if !t.is_empty() {
                        out.push(t.to_string());
                    }
                }
            }
            Some(out)
        }
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return None;
            }
            if trimmed.starts_with('[') {
                if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(trimmed) {
                    return parse_string_list(&Value::Array(items));
                }
            }
            let out: Vec<String> = trimmed
                .split(|c: char| c == ',' || c == '，' || c == '\n' || c == ';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            if out.is_empty() { None } else { Some(out) }
        }
        _ => None,
    }
}

fn parse_group_list(val: &Value) -> Vec<Value> {
    match val {
        Value::Array(items) => items.clone(),
        Value::String(text) => serde_json::from_str::<Vec<Value>>(text).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// 解析 LunaTV / MoonTV / LibreTV 兼容的 JSON 源配置：
/// 支持以下三种结构：
/// 1) `{ "api_site": { "key": { "name": "...", "api": "..." } } }`
/// 2) `{ "key": { "name": "...", "api": "..." } }`
/// 3) `[ { "key": "...", "name": "...", "api": "..." } ]`
pub fn parse_lunatv_sources_json(raw: &str) -> Vec<SourceSite> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let parsed: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };

    let mut out = Vec::new();
    if let Some(arr) = parsed.as_array() {
        for (idx, item) in arr.iter().enumerate() {
            let disabled = flag_of(&item["disabled"], false);
            if disabled {
                continue;
            }
            let api = match item["api"].as_str().and_then(normalize_api_url) {
                Some(u) => u,
                None => continue,
            };
            let raw_key = item["key"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("sub_{}", idx + 1));
            let key = sanitize_source_key(&raw_key);
            if key.is_empty() {
                continue;
            }
            let name = text_of(&item["name"], &key);
            out.push(SourceSite {
                key,
                name,
                api,
                builtin: false,
            });
        }
        return out;
    }

    let obj = match parsed.as_object() {
        Some(m) => m,
        None => return Vec::new(),
    };

    let map = obj
        .get("api_site")
        .and_then(|v| v.as_object())
        .unwrap_or(obj);

    for (raw_key, val) in map {
        let entry = match val.as_object() {
            Some(e) => e,
            None => continue,
        };
        if entry.get("disabled").map(|v| flag_of(v, false)).unwrap_or(false) {
            continue;
        }
        let api = match entry
            .get("api")
            .and_then(|v| v.as_str())
            .and_then(normalize_api_url)
        {
            Some(u) => u,
            None => continue,
        };
        let key = sanitize_source_key(raw_key);
        if key.is_empty() {
            continue;
        }
        let name = entry
            .get("name")
            .map(|v| text_of(v, &key))
            .unwrap_or_else(|| key.clone());
        out.push(SourceSite {
            key,
            name,
            api,
            builtin: false,
        });
    }
    out
}

fn fetch_remote_subscription(sub_url: &str) -> Vec<SourceSite> {
    let url = match normalize_api_url(sub_url) {
        Some(u) => u,
        None => return Vec::new(),
    };
    let cache_key = format!("usdfan_cinema:sub:{}", simple_hash(&url));
    if let Some(cached) = cache_get(&cache_key) {
        return parse_lunatv_sources_json(&cached);
    }

    let resp = host_call(
        "http.safe_fetch",
        &json!({
            "url": url,
            "method": "GET",
            "headers": {
                "User-Agent": "Mozilla/5.0 (compatible; LightSNS-Cinema/1.0)",
                "Accept": "application/json, text/plain, */*"
            },
            "timeout_ms": 8000,
            "max_bytes": 524288
        }),
    );

    if let Ok(data) = resp {
        let status = data["status"].as_u64().unwrap_or(0);
        if (200..300).contains(&status) {
            let body = data["body"].as_str().unwrap_or("");
            let parsed = parse_lunatv_sources_json(body);
            if !parsed.is_empty() {
                cache_set(&cache_key, body, 3600);
            }
            return parsed;
        }
    }
    Vec::new()
}

pub fn simple_hash(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}", hash)
}

fn parse_group_sources(val: &Value) -> Vec<SourceSite> {
    let mut out = Vec::new();
    for (idx, item) in parse_group_list(val).into_iter().enumerate() {
        if !flag_of(&item["enabled"], true) {
            continue;
        }
        let api = match item["api"].as_str().and_then(normalize_api_url) {
            Some(u) => u,
            None => continue,
        };
        let raw_key = text_of(&item["key"], &format!("src_{}", idx + 1));
        let key = sanitize_source_key(&raw_key);
        if key.is_empty() {
            continue;
        }
        let name = text_of(&item["name"], &key);
        let is_builtin = BUILTIN_SOURCES.iter().any(|(bk, _, _, _)| *bk == key);
        out.push(SourceSite {
            key,
            name,
            api,
            builtin: is_builtin,
        });
    }
    out
}

pub fn resolve_primary_sources(raw: &Value) -> Vec<SourceSite> {
    let mut ordered_keys: Vec<String> = Vec::new();
    let mut source_map: HashMap<String, SourceSite> = HashMap::new();

    let mut upsert_source = |site: SourceSite| {
        if !source_map.contains_key(&site.key) {
            ordered_keys.push(site.key.clone());
        }
        source_map.insert(site.key.clone(), site);
    };

    // 优先使用新版统一可编辑列表 `usdfan_cinema_sources`（只要后台保存过，就完全尊重站长的增删改与排序）
    let unified_val = raw.get("usdfan_cinema_sources").unwrap_or(&Value::Null);
    if !unified_val.is_null() {
        for site in parse_group_sources(unified_val) {
            upsert_source(site);
        }
    } else {
        // 首次安装尚未保存或从 v1.0.0/v1.0.1 升级：平滑兼容内置默认源 + 旧版自定义源
        let enabled_builtin: HashSet<String> =
            parse_string_list(&raw["usdfan_cinema_builtin_sources"])
                .unwrap_or_else(default_enabled_builtin_keys)
                .into_iter()
                .map(|s| sanitize_source_key(&s))
                .collect();

        for (key, name, api, _) in BUILTIN_SOURCES {
            if enabled_builtin.contains(*key) {
                upsert_source(SourceSite {
                    key: (*key).to_string(),
                    name: (*name).to_string(),
                    api: (*api).to_string(),
                    builtin: true,
                });
            }
        }

        for site in parse_group_sources(&raw["usdfan_cinema_custom_sources"]) {
            upsert_source(site);
        }
    }

    ordered_keys
        .into_iter()
        .filter_map(|k| source_map.remove(&k))
        .collect()
}

pub fn load_config() -> CinemaConfig {
    let raw = host_call(
        "options.module.get",
        &json!({
            "keys": SETTING_KEYS,
            "source": true
        }),
    )
    .unwrap_or_else(|_| json!({}));

    let route = normalize_route(&text_of(&raw["usdfan_cinema_route"], "/cinema"));
    let title = text_of(&raw["usdfan_cinema_title"], "影视中心");

    let default_engine_raw = text_of(&raw["usdfan_cinema_default_engine"], "douban");
    let default_engine = match default_engine_raw.as_str() {
        "library" => "library".to_string(),
        _ => "douban".to_string(),
    };

    let adblock_raw = text_of(&raw["usdfan_cinema_adblock_mode"], "smart");
    let adblock_mode = match adblock_raw.as_str() {
        "gentle" | "off" => adblock_raw,
        _ => "smart".to_string(),
    };

    let backend_clean = flag_of(&raw["usdfan_cinema_backend_clean"], true);
    let auto_optimize = flag_of(&raw["usdfan_cinema_auto_optimize"], true);
    let search_timeout_ms = clamp_u64(&raw["usdfan_cinema_search_timeout_ms"], 8000, 3000, 20000);

    let douban_api_proxy = text_of(&raw["usdfan_cinema_douban_api_proxy"], "")
        .trim_end_matches('/')
        .to_string();
    let douban_img_mode_raw = text_of(&raw["usdfan_cinema_douban_img_mode"], "noreferrer");
    let douban_img_mode = match douban_img_mode_raw.as_str() {
        "cmliussss_tx" | "cmliussss_ali" | "custom" => douban_img_mode_raw,
        _ => "noreferrer".to_string(),
    };
    let douban_img_proxy = text_of(&raw["usdfan_cinema_douban_img_proxy"], "");
    let content_filter = flag_of(&raw["usdfan_cinema_content_filter"], true);

    let mut block_words: Vec<String> = DEFAULT_YELLOW_WORDS
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let custom_words = text_of(&raw["usdfan_cinema_custom_block_words"], "");
    for line in custom_words.lines() {
        for part in line.split(|c: char| c == ',' || c == '，') {
            let w = part.trim().to_ascii_lowercase();
            if !w.is_empty() && !block_words.contains(&w) {
                block_words.push(w);
            }
        }
    }

    // 1. 主播放源列表（新版统一列表优先，未保存时平滑兜底默认预置源）
    let mut ordered_keys: Vec<String> = Vec::new();
    let mut source_map: HashMap<String, SourceSite> = HashMap::new();
    let mut upsert_source = |site: SourceSite| {
        if !source_map.contains_key(&site.key) {
            ordered_keys.push(site.key.clone());
        }
        source_map.insert(site.key.clone(), site);
    };

    for site in resolve_primary_sources(&raw) {
        upsert_source(site);
    }

    // 2. 后台粘贴的批量 JSON 源（可选）
    let extra_json = text_of(&raw["usdfan_cinema_extra_json"], "");
    if !extra_json.is_empty() {
        for site in parse_lunatv_sources_json(&extra_json) {
            upsert_source(site);
        }
    }

    // 3. 远程 JSON 订阅链接（可选）
    let sub_url = text_of(&raw["usdfan_cinema_sub_url"], "");
    if !sub_url.is_empty() {
        for site in fetch_remote_subscription(&sub_url) {
            upsert_source(site);
        }
    }

    let sources: Vec<SourceSite> = ordered_keys
        .into_iter()
        .filter_map(|k| source_map.remove(&k))
        .collect();

    let wanted_lib = sanitize_source_key(&text_of(&raw["usdfan_cinema_default_library_source"], "lzzy"));
    let default_library_source = if sources.iter().any(|s| s.key == wanted_lib) {
        wanted_lib
    } else {
        sources
            .first()
            .map(|s| s.key.clone())
            .unwrap_or_else(|| "lzzy".to_string())
    };

    CinemaConfig {
        route,
        title,
        default_engine,
        default_library_source,
        sources,
        adblock_mode,
        backend_clean,
        auto_optimize,
        search_timeout_ms,
        douban_api_proxy,
        douban_img_mode,
        douban_img_proxy,
        content_filter,
        block_words,
    }
}

impl CinemaConfig {
    pub fn find_source(&self, key: &str) -> Option<&SourceSite> {
        let k = sanitize_source_key(key);
        self.sources.iter().find(|s| s.key == k)
    }

    pub fn public_sources_json(&self) -> Vec<Value> {
        self.sources
            .iter()
            .map(|s| {
                json!({
                    "key": s.key,
                    "name": s.name,
                    "builtin": s.builtin
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lunatv_api_site_format() {
        let raw = r#"{
            "cache_time": 7200,
            "api_site": {
                "demo1": { "api": "https://example.com/api.php/provide/vod/", "name": "示例源1" },
                "bad": { "api": "ftp://evil.com/vod", "name": "非法协议" },
                "off": { "api": "https://example.org/vod/", "name": "已停用", "disabled": true }
            }
        }"#;
        let list = parse_lunatv_sources_json(raw);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].key, "demo1");
        assert_eq!(list[0].name, "示例源1");
        assert_eq!(list[0].api, "https://example.com/api.php/provide/vod/");
    }

    #[test]
    fn parses_array_source_format() {
        let raw = r#"[
            {"key": "MySource!", "name": "自建站", "api": "https://vod.example.net/api.php/provide/vod/"}
        ]"#;
        let list = parse_lunatv_sources_json(raw);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].key, "mysource");
    }

    #[test]
    fn normalizes_route_consistently() {
        assert_eq!(normalize_route("cinema/"), "/cinema");
        assert_eq!(normalize_route("  /movies/// "), "/movies");
        assert_eq!(normalize_route(""), "/cinema");
    }

    #[test]
    fn unified_editable_sources_respects_deletions_and_edits() {
        let saved = json!({
            "usdfan_cinema_sources": [
                { "key": "lzzy", "name": "量子新域名", "api": "https://new.lz.example/api.php/provide/vod/", "enabled": true },
                { "key": "dead", "name": "已停用源", "api": "https://dead.example/vod/", "enabled": false }
            ]
        });
        let list = resolve_primary_sources(&saved);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].key, "lzzy");
        assert_eq!(list[0].api, "https://new.lz.example/api.php/provide/vod/");

        // 未保存过时自动加载预置默认源
        let fresh = resolve_primary_sources(&json!({}));
        assert_eq!(fresh.len(), 10);
    }
}
