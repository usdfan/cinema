use serde_json::{json, Value};

use crate::config::{simple_hash, CinemaConfig, SourceSite};
use crate::{cache_get, cache_set, host_call, is_http_url, text_of, url_encode, val_u64};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EpisodeItem {
    pub name: String,
    pub url: String,
}

/// 清理 MacCMS 简介中的 HTML 标签与常见实体
pub fn clean_html_text(raw: &str) -> String {
    let mut no_tags = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => {
                in_tag = true;
                no_tags.push(' ');
            }
            '>' => {
                in_tag = false;
            }
            _ if !in_tag => no_tags.push(ch),
            _ => {}
        }
    }

    let decoded = no_tags
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&ldquo;", "“")
        .replace("&rdquo;", "”")
        .replace("&mdash;", "—")
        .replace("&hellip;", "…")
        .replace("\u{3000}", " ");

    let mut out = String::with_capacity(decoded.len());
    let mut prev_space = false;
    for ch in decoded.chars() {
        if ch.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

pub fn extract_year(raw: &str) -> String {
    let bytes = raw.as_bytes();
    if bytes.len() >= 4 {
        for i in 0..=(bytes.len() - 4) {
            if bytes[i..i + 4].iter().all(|b| b.is_ascii_digit()) {
                let slice = &raw[i..i + 4];
                if slice.starts_with("19") || slice.starts_with("20") {
                    return slice.to_string();
                }
            }
        }
    }
    String::new()
}

pub fn is_m3u8_url(url: &str) -> bool {
    let u = url.trim();
    if !is_http_url(u) {
        return false;
    }
    let path_only = u
        .split('?')
        .next()
        .unwrap_or(u)
        .split('#')
        .next()
        .unwrap_or(u)
        .to_ascii_lowercase();
    path_only.ends_with(".m3u8") || u.to_ascii_lowercase().contains(".m3u8?")
}

/// 从 MacCMS `vod_play_url` 中解析最佳 M3U8 线路（集数最多的有效 m3u8 播放组）
pub fn parse_m3u8_episodes(play_url: &str) -> Vec<EpisodeItem> {
    let mut best: Vec<EpisodeItem> = Vec::new();
    for group in play_url.split("$$$") {
        let mut current: Vec<EpisodeItem> = Vec::new();
        for entry in group.split('#') {
            let trimmed = entry.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (ep_name, ep_url) = match trimmed.split_once('$') {
                Some((left, right)) => (left.trim(), right.trim()),
                None => ("正片", trimmed),
            };
            if is_m3u8_url(ep_url) {
                let clean_name = if ep_name.is_empty() {
                    format!("第{}集", current.len() + 1)
                } else {
                    ep_name.to_string()
                };
                current.push(EpisodeItem {
                    name: clean_name,
                    url: ep_url.to_string(),
                });
            }
        }
        if current.len() > best.len() {
            best = current;
        }
    }
    best
}

pub fn is_blocked_content(cfg: &CinemaConfig, title: &str, type_name: &str, vod_class: &str) -> bool {
    if !cfg.content_filter {
        return false;
    }
    let haystack = format!("{} {} {}", title, type_name, vod_class).to_ascii_lowercase();
    cfg.block_words.iter().any(|w| {
        if w == "av" {
            // 避免误伤如 "Avatar" / "Brave" 等英文单词，仅匹配独立词或中文环境
            let padded = format!(" {} ", haystack);
            padded.contains(" av ") || haystack.contains("av女") || haystack.contains("国产av")
        } else {
            haystack.contains(w.as_str())
        }
    })
}

fn normalize_vod_item(cfg: &CinemaConfig, site: &SourceSite, item: &Value, include_episodes: bool) -> Option<Value> {
    let vod_id = text_of(&item["vod_id"], "");
    let id = if vod_id.is_empty() {
        let n = val_u64(&item["vod_id"]);
        if n == 0 {
            return None;
        }
        n.to_string()
    } else {
        vod_id
    };

    let title = text_of(&item["vod_name"], "");
    if title.is_empty() {
        return None;
    }
    let type_name = text_of(&item["type_name"], "");
    let vod_class = text_of(&item["vod_class"], "");
    if is_blocked_content(cfg, &title, &type_name, &vod_class) {
        return None;
    }

    let play_url = item["vod_play_url"].as_str().unwrap_or("");
    let episodes = parse_m3u8_episodes(play_url);
    if episodes.is_empty() {
        return None;
    }

    let poster = text_of(&item["vod_pic"], "");
    let raw_year = match &item["vod_year"] {
        Value::Number(n) => n.to_string(),
        v => text_of(v, ""),
    };
    let year = extract_year(&raw_year);
    let remarks = text_of(&item["vod_remarks"], "");
    let area = text_of(&item["vod_area"], "");
    let actor = text_of(&item["vod_actor"], "");
    let director = text_of(&item["vod_director"], "");
    let score = match &item["vod_douban_score"] {
        Value::Number(n) => n.to_string(),
        v => text_of(v, ""),
    };
    let douban_id = {
        let s = text_of(&item["vod_douban_id"], "");
        if !s.is_empty() && s != "0" {
            s
        } else {
            let n = val_u64(&item["vod_douban_id"]);
            if n > 0 { n.to_string() } else { String::new() }
        }
    };
    let desc = clean_html_text(item["vod_content"].as_str().unwrap_or(""));

    let ep_count = episodes.len();
    let first_m3u8 = episodes.first().map(|e| e.url.clone()).unwrap_or_default();

    let mut obj = json!({
        "id": id,
        "source": site.key,
        "source_name": site.name,
        "title": title,
        "poster": poster,
        "year": year,
        "remarks": remarks,
        "type_name": type_name,
        "class": vod_class,
        "area": area,
        "actor": actor,
        "director": director,
        "score": score,
        "douban_id": douban_id,
        "desc": desc,
        "episode_count": ep_count,
        "first_url": first_m3u8
    });

    if include_episodes {
        let ep_json: Vec<Value> = episodes
            .into_iter()
            .map(|e| json!({ "name": e.name, "url": e.url }))
            .collect();
        obj["episodes"] = Value::Array(ep_json);
    }

    Some(obj)
}

fn build_api_url(base: &str, query_part: &str) -> String {
    if base.contains('?') {
        format!("{}&{}", base.trim_end_matches('&'), query_part)
    } else {
        format!("{}?{}", base, query_part)
    }
}

fn fetch_maccms_json(url: &str, timeout_ms: u64) -> Result<Value, String> {
    let resp = host_call(
        "http.safe_fetch",
        &json!({
            "url": url,
            "method": "GET",
            "headers": {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
                "Accept": "application/json, text/plain, */*"
            },
            "timeout_ms": timeout_ms.clamp(3000, 20000),
            "max_bytes": 4194304
        }),
    )?;

    let status = resp["status"].as_u64().unwrap_or(0);
    if !(200..300).contains(&status) {
        return Err(format!("资源站返回 HTTP {}", status));
    }
    let body = resp["body"].as_str().unwrap_or("");
    serde_json::from_str::<Value>(body).map_err(|_| "资源站返回 JSON 解析失败".to_string())
}

fn normalize_search_text(raw: &str) -> String {
    raw.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '·' | '-'
                        | '_'
                        | ':'
                        | '：'
                        | '!'
                        | '！'
                        | '?'
                        | '？'
                        | ','
                        | '，'
                        | '.'
                        | '。'
                        | '('
                        | ')'
                        | '（'
                        | '）'
                        | '['
                        | ']'
                        | '【'
                        | '】'
                        | '《'
                        | '》'
                        | '\''
                        | '"'
                        | '“'
                        | '”'
                )
        })
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 校验资源站返回的搜索条目是否与关键词相关（剔除部分源无命中时回退返回的无关首页片单）
pub fn matches_search_query(query: &str, title: &str, sub_name: &str, actor: &str) -> bool {
    let q_norm = normalize_search_text(query);
    if q_norm.is_empty() {
        return true;
    }
    let hay = normalize_search_text(&format!("{} {} {}", title, sub_name, actor));
    if hay.contains(&q_norm) {
        return true;
    }
    let tokens: Vec<String> = query
        .split_whitespace()
        .map(normalize_search_text)
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.len() > 1 && tokens.iter().all(|t| hay.contains(t.as_str())) {
        return true;
    }
    let q_chars: Vec<char> = q_norm.chars().collect();
    if q_chars.len() >= 3 {
        let matched = q_chars.iter().filter(|&&c| hay.contains(c)).count();
        if matched * 10 >= q_chars.len() * 8 {
            return true;
        }
    }
    false
}

pub fn search_one(cfg: &CinemaConfig, source_key: &str, query: &str, page: u64) -> Result<Value, String> {
    let site = cfg
        .find_source(source_key)
        .ok_or_else(|| format!("未找到播放源：{}", source_key))?;
    let kw = query.trim();
    if kw.is_empty() {
        return Ok(json!({
            "source": site.key,
            "source_name": site.name,
            "items": [],
            "page": 1,
            "pagecount": 0
        }));
    }
    let pg = page.clamp(1, 20);
    let cache_key = format!(
        "usdfan_cinema:search2:{}:{}:{}:{}",
        site.key,
        if cfg.content_filter { "f1" } else { "f0" },
        pg,
        simple_hash(kw)
    );
    if let Some(cached) = cache_get(&cache_key) {
        if let Ok(v) = serde_json::from_str::<Value>(&cached) {
            return Ok(v);
        }
    }

    let url = build_api_url(
        &site.api,
        &format!("ac=videolist&wd={}&pg={}", url_encode(kw), pg),
    );
    let data = fetch_maccms_json(&url, cfg.search_timeout_ms)?;

    let mut items = Vec::new();
    if let Some(list) = data["list"].as_array() {
        for raw in list {
            let raw_title = text_of(&raw["vod_name"], "");
            let raw_sub = text_of(&raw["vod_sub"], "");
            let raw_actor = text_of(&raw["vod_actor"], "");
            if !matches_search_query(kw, &raw_title, &raw_sub, &raw_actor) {
                continue;
            }
            if let Some(item) = normalize_vod_item(cfg, site, raw, true) {
                items.push(item);
            }
        }
    }

    let pagecount = val_u64(&data["pagecount"]).max(if items.is_empty() { 0 } else { 1 });
    let result = json!({
        "source": site.key,
        "source_name": site.name,
        "items": items,
        "page": pg,
        "pagecount": pagecount
    });
    if let Ok(serialized) = serde_json::to_string(&result) {
        cache_set(&cache_key, &serialized, 600);
    }
    Ok(result)
}

pub fn fetch_detail(cfg: &CinemaConfig, source_key: &str, vod_id: &str) -> Result<Value, String> {
    let site = cfg
        .find_source(source_key)
        .ok_or_else(|| format!("未找到播放源：{}", source_key))?;
    let id = vod_id.trim();
    if id.is_empty() {
        return Err("缺少影片 ID".to_string());
    }

    let cache_key = format!("usdfan_cinema:detail:{}:{}", site.key, simple_hash(id));
    if let Some(cached) = cache_get(&cache_key) {
        if let Ok(v) = serde_json::from_str::<Value>(&cached) {
            return Ok(v);
        }
    }

    let url = build_api_url(&site.api, &format!("ac=videolist&ids={}", url_encode(id)));
    let data = fetch_maccms_json(&url, cfg.search_timeout_ms)?;

    let first = data["list"]
        .as_array()
        .and_then(|arr| arr.first())
        .ok_or_else(|| "该源暂无此影片详情".to_string())?;

    let item = normalize_vod_item(cfg, site, first, true)
        .ok_or_else(|| "该影片暂无可用 M3U8 播放线路或已被过滤".to_string())?;

    if let Ok(serialized) = serde_json::to_string(&item) {
        cache_set(&cache_key, &serialized, 900);
    }
    Ok(item)
}

pub fn fetch_library(cfg: &CinemaConfig, source_key: &str, type_id: &str, page: u64) -> Result<Value, String> {
    let chosen_key = if source_key.trim().is_empty() {
        cfg.default_library_source.as_str()
    } else {
        source_key.trim()
    };
    let site = cfg
        .find_source(chosen_key)
        .or_else(|| cfg.sources.first())
        .ok_or_else(|| "没有可用的播放源".to_string())?;

    let pg = page.clamp(1, 50);
    let tid = type_id.trim();

    // 1. 获取分类目录（缓存 1 小时）
    let cat_cache_key = format!(
        "usdfan_cinema:cats:{}:{}",
        site.key,
        if cfg.content_filter { "f1" } else { "f0" }
    );
    let categories: Vec<Value> = if let Some(cached) = cache_get(&cat_cache_key) {
        serde_json::from_str(&cached).unwrap_or_default()
    } else {
        let cat_url = build_api_url(&site.api, "ac=list");
        let cats = match fetch_maccms_json(&cat_url, cfg.search_timeout_ms) {
            Ok(d) => {
                let mut list = Vec::new();
                if let Some(arr) = d["class"].as_array() {
                    for c in arr {
                        let name = text_of(&c["type_name"], "");
                        let cid = {
                            let s = text_of(&c["type_id"], "");
                            if !s.is_empty() { s } else { val_u64(&c["type_id"]).to_string() }
                        };
                        if name.is_empty() || cid == "0" || cid.is_empty() {
                            continue;
                        }
                        if is_blocked_content(cfg, "", &name, "") {
                            continue;
                        }
                        list.push(json!({ "id": cid, "name": name }));
                    }
                }
                if !list.is_empty() {
                    if let Ok(s) = serde_json::to_string(&list) {
                        cache_set(&cat_cache_key, &s, 3600);
                    }
                }
                list
            }
            Err(_) => Vec::new(),
        };
        cats
    };

    // 2. 获取片单分页（缓存 10 分钟）
    let list_cache_key = format!(
        "usdfan_cinema:lib:{}:{}:{}:{}",
        site.key,
        if cfg.content_filter { "f1" } else { "f0" },
        if tid.is_empty() { "all" } else { tid },
        pg
    );
    if let Some(cached) = cache_get(&list_cache_key) {
        if let Ok(mut v) = serde_json::from_str::<Value>(&cached) {
            v["categories"] = Value::Array(categories);
            return Ok(v);
        }
    }

    let query = if tid.is_empty() || tid == "all" {
        format!("ac=videolist&pg={}", pg)
    } else {
        format!("ac=videolist&t={}&pg={}", url_encode(tid), pg)
    };
    let url = build_api_url(&site.api, &query);
    let data = fetch_maccms_json(&url, cfg.search_timeout_ms)?;

    let mut items = Vec::new();
    if let Some(list) = data["list"].as_array() {
        for raw in list {
            if let Some(item) = normalize_vod_item(cfg, site, raw, false) {
                items.push(item);
            }
        }
    }

    let pagecount = val_u64(&data["pagecount"]).max(1);
    let total = val_u64(&data["total"]);
    let payload = json!({
        "source": site.key,
        "source_name": site.name,
        "type_id": if tid.is_empty() { "all" } else { tid },
        "page": pg,
        "pagecount": pagecount,
        "total": total,
        "items": items
    });
    if let Ok(s) = serde_json::to_string(&payload) {
        cache_set(&list_cache_key, &s, 600);
    }

    let mut full = payload;
    full["categories"] = Value::Array(categories);
    Ok(full)
}

pub fn ping_source(cfg: &CinemaConfig, source_key: &str) -> Result<Value, String> {
    let site = cfg
        .find_source(source_key)
        .ok_or_else(|| format!("未找到播放源：{}", source_key))?;
    let url = build_api_url(&site.api, "ac=videolist&pg=1");

    match fetch_maccms_json(&url, 6000) {
        Ok(data) => {
            let arr = data["list"].as_array().cloned().unwrap_or_default();
            let count = arr.len();
            let m3u8_ready = arr
                .iter()
                .take(8)
                .any(|it| !parse_m3u8_episodes(it["vod_play_url"].as_str().unwrap_or("")).is_empty());
            Ok(json!({
                "key": site.key,
                "name": site.name,
                "ok": count > 0 && m3u8_ready,
                "item_count": count,
                "has_m3u8": m3u8_ready,
                "error": if count == 0 { "返回空片单" } else if !m3u8_ready { "未检测到 M3U8 线路" } else { "" }
            }))
        }
        Err(err) => Ok(json!({
            "key": site.key,
            "name": site.name,
            "ok": false,
            "item_count": 0,
            "has_m3u8": false,
            "error": err
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_richest_m3u8_line_from_vod_play_url() {
        let raw = "正片$https://player.example.com/share/123$$$第01集$https://cdn.a.com/1.m3u8#第02集$https://cdn.a.com/2.m3u8?token=abc";
        let eps = parse_m3u8_episodes(raw);
        assert_eq!(eps.len(), 2);
        assert_eq!(eps[0].name, "第01集");
        assert_eq!(eps[1].url, "https://cdn.a.com/2.m3u8?token=abc");
    }

    #[test]
    fn cleans_html_and_entities() {
        let s = "<p>这是一部&nbsp;<strong>好电影</strong>&mdash;值得观看。</p>";
        assert_eq!(clean_html_text(s), "这是一部 好电影 —值得观看。");
    }

    #[test]
    fn extracts_four_digit_year() {
        assert_eq!(extract_year("2025-11-01"), "2025");
        assert_eq!(extract_year("未知"), "");
    }

    #[test]
    fn filters_unrelated_maccms_fallback_search_results() {
        assert!(matches_search_query("流浪地球", "流浪地球2", "", ""));
        assert!(matches_search_query("沈腾", "欢迎来龙餐馆", "", "沈腾,马丽"));
        assert!(!matches_search_query("流浪地球", "飞越生命：灵魂重燃", "", ""));
        assert!(!matches_search_query("流浪地球", "异人酒店2", "", ""));
    }
}
