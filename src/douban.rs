use serde_json::{json, Value};

use crate::config::{simple_hash, CinemaConfig};
use crate::{cache_get, cache_set, host_call, is_http_url, text_of, url_encode, val_u64};

fn douban_base(cfg: &CinemaConfig) -> String {
    if is_http_url(&cfg.douban_api_proxy) {
        cfg.douban_api_proxy.trim_end_matches('/').to_string()
    } else {
        "https://m.douban.com".to_string()
    }
}

fn fetch_douban_json(url: &str) -> Result<Value, String> {
    let resp = host_call(
        "http.safe_fetch",
        &json!({
            "url": url,
            "method": "GET",
            "headers": {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
                "Referer": "https://movie.douban.com/",
                "Origin": "https://movie.douban.com",
                "Accept": "application/json, text/plain, */*"
            },
            "timeout_ms": 9000,
            "max_bytes": 2097152
        }),
    )?;

    let status = resp["status"].as_u64().unwrap_or(0);
    if !(200..300).contains(&status) {
        return Err(format!("豆瓣接口返回 HTTP {}", status));
    }
    let body = resp["body"].as_str().unwrap_or("");
    serde_json::from_str::<Value>(body).map_err(|_| "豆瓣响应 JSON 解析失败".to_string())
}

fn map_douban_items(data: &Value, media_kind: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let Some(items) = data["items"].as_array() else {
        return out;
    };
    for it in items {
        let id = match &it["id"] {
            Value::Number(n) => n.to_string(),
            v => text_of(v, ""),
        };
        let title = text_of(&it["title"], "");
        if title.is_empty() {
            continue;
        }
        let pic_large = text_of(&it["pic"]["large"], "");
        let pic_normal = text_of(&it["pic"]["normal"], "");
        let poster = if !pic_normal.is_empty() { pic_normal } else { pic_large.clone() };
        let backdrop = if !pic_large.is_empty() { pic_large } else { poster.clone() };

        let rate_num = it["rating"]["value"].as_f64().unwrap_or(0.0);
        let rate = if rate_num > 0.0 {
            format!("{:.1}", rate_num)
        } else {
            String::new()
        };

        let subtitle = text_of(&it["card_subtitle"], "");
        let raw_year = match &it["year"] {
            Value::Number(n) => n.to_string(),
            v => text_of(v, ""),
        };
        let year = if !raw_year.is_empty() {
            crate::vod::extract_year(&raw_year)
        } else {
            crate::vod::extract_year(&subtitle)
        };

        out.push(json!({
            "id": id,
            "title": title,
            "poster": poster,
            "backdrop": backdrop,
            "rate": rate,
            "year": year,
            "subtitle": subtitle,
            "kind": media_kind
        }));
    }
    out
}

pub fn fetch_recent_hot(
    cfg: &CinemaConfig,
    kind: &str,
    category: &str,
    sub_type: &str,
    start: u64,
    limit: u64,
) -> Result<Vec<Value>, String> {
    let safe_kind = if kind == "tv" { "tv" } else { "movie" };
    let safe_limit = limit.clamp(1, 50);
    let safe_start = start.min(200);

    let cache_key = format!(
        "usdfan_cinema:db:hot:{}:{}:{}:{}:{}",
        safe_kind,
        simple_hash(category),
        simple_hash(sub_type),
        safe_start,
        safe_limit
    );
    if let Some(cached) = cache_get(&cache_key) {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&cached) {
            return Ok(arr);
        }
    }

    let url = format!(
        "{}/rexxar/api/v2/subject/recent_hot/{}?start={}&limit={}&category={}&type={}",
        douban_base(cfg),
        safe_kind,
        safe_start,
        safe_limit,
        url_encode(category),
        url_encode(sub_type)
    );
    let data = fetch_douban_json(&url)?;
    let items = map_douban_items(&data, safe_kind);
    if !items.is_empty() {
        if let Ok(s) = serde_json::to_string(&items) {
            cache_set(&cache_key, &s, 1800);
        }
    }
    Ok(items)
}

pub fn fetch_home(cfg: &CinemaConfig) -> Value {
    let movies = fetch_recent_hot(cfg, "movie", "热门", "全部", 0, 14).unwrap_or_default();
    let tv_shows = fetch_recent_hot(cfg, "tv", "tv", "tv", 0, 14).unwrap_or_default();
    let anime = fetch_recent_hot(cfg, "tv", "tv", "tv_animation", 0, 12).unwrap_or_default();
    let variety = fetch_recent_hot(cfg, "tv", "show", "show", 0, 12).unwrap_or_default();

    let degraded = movies.is_empty() && tv_shows.is_empty() && anime.is_empty() && variety.is_empty();

    let spotlight = movies
        .iter()
        .find(|m| !text_of(&m["backdrop"], "").is_empty())
        .or_else(|| movies.first())
        .or_else(|| tv_shows.first())
        .cloned()
        .unwrap_or(Value::Null);

    json!({
        "degraded": degraded,
        "spotlight": spotlight,
        "rails": [
            { "key": "movie", "title": "热门电影", "kind": "movie", "category": "热门", "type": "全部", "items": movies },
            { "key": "tv", "title": "热播剧集", "kind": "tv", "category": "tv", "type": "tv", "items": tv_shows },
            { "key": "anime", "title": "人气动漫", "kind": "tv", "category": "tv", "type": "tv_animation", "items": anime },
            { "key": "variety", "title": "精选综艺", "kind": "tv", "category": "show", "type": "show", "items": variety }
        ]
    })
}

pub fn fetch_list(cfg: &CinemaConfig, params: &Value) -> Result<Value, String> {
    let tab = text_of(&params["tab"], "movie");
    let tag = text_of(&params["tag"], "全部");
    let region = text_of(&params["region"], "全部");
    let year = text_of(&params["year"], "全部");
    let sort = text_of(&params["sort"], "U");
    let start = val_u64(&params["start"]).min(200);
    let raw_limit = val_u64(&params["limit"]);
    let limit = if raw_limit == 0 { 24 } else { raw_limit.clamp(12, 40) };

    // 快捷热门榜单优先走 recent_hot（响应更稳）
    if region == "全部" && year == "全部" && sort == "U" {
        let (kind, cat, typ) = match tab.as_str() {
            "movie" => {
                let c = match tag.as_str() {
                    "最新" | "豆瓣高分" | "冷门佳片" => tag.as_str(),
                    _ => "热门",
                };
                let t = match tag.as_str() {
                    "华语" | "欧美" | "韩国" | "日本" => tag.as_str(),
                    _ => "全部",
                };
                ("movie", c, t)
            }
            "tv" => {
                let t = match tag.as_str() {
                    "国产剧" => "tv_domestic",
                    "欧美剧" => "tv_american",
                    "日剧" => "tv_japanese",
                    "韩剧" => "tv_korean",
                    "纪录片" => "tv_documentary",
                    _ => "tv",
                };
                ("tv", "tv", t)
            }
            "anime" => ("tv", "tv", "tv_animation"),
            "variety" => {
                let t = match tag.as_str() {
                    "国内" => "show_domestic",
                    "国外" => "show_foreign",
                    _ => "show",
                };
                ("tv", "show", t)
            }
            _ => ("movie", "热门", "全部"),
        };

        let items = fetch_recent_hot(cfg, kind, cat, typ, start, limit)?;
        return Ok(json!({
            "tab": tab,
            "start": start,
            "limit": limit,
            "has_more": items.len() as u64 >= limit,
            "items": items
        }));
    }

    // 多维筛选走 recommend 接口
    let kind = if tab == "movie" { "movie" } else { "tv" };
    let mut selected = json!({});
    let mut tags: Vec<String> = Vec::new();

    if tab == "anime" {
        selected["类型"] = json!("动画");
        tags.push("动画".to_string());
    } else if tab == "variety" {
        selected["形式"] = json!("综艺");
        tags.push("综艺".to_string());
    }

    if tag != "全部" && !tag.is_empty() && !matches!(tag.as_str(), "最新" | "豆瓣高分" | "冷门佳片") {
        tags.push(tag.clone());
    }
    if region != "全部" && !region.is_empty() {
        selected["地区"] = json!(region);
        tags.push(region.clone());
    }
    if year != "全部" && !year.is_empty() {
        tags.push(year.clone());
    }

    let tags_str = tags.join(",");
    let selected_str = selected.to_string();
    let cache_key = format!(
        "usdfan_cinema:db:rec:{}:{}:{}:{}:{}",
        kind,
        simple_hash(&selected_str),
        simple_hash(&tags_str),
        sort,
        start
    );
    if let Some(cached) = cache_get(&cache_key) {
        if let Ok(v) = serde_json::from_str::<Value>(&cached) {
            return Ok(v);
        }
    }

    let mut url = format!(
        "{}/rexxar/api/v2/{}/recommend?refresh=0&start={}&count={}&selected_categories={}&uncollect=false&score_range=0,10&tags={}",
        douban_base(cfg),
        kind,
        start,
        limit,
        url_encode(&selected_str),
        url_encode(&tags_str)
    );
    if !sort.is_empty() && sort != "T" {
        url.push_str("&sort=");
        url.push_str(&url_encode(&sort));
    }

    let data = fetch_douban_json(&url)?;
    let items = map_douban_items(&data, kind);
    let out = json!({
        "tab": tab,
        "start": start,
        "limit": limit,
        "has_more": items.len() as u64 >= limit,
        "items": items
    });
    if !items.is_empty() {
        if let Ok(s) = serde_json::to_string(&out) {
            cache_set(&cache_key, &s, 1800);
        }
    }
    Ok(out)
}

pub fn is_allowed_poster_url(url: &str) -> bool {
    if !is_http_url(url) {
        return false;
    }
    let without_scheme = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or("");
    let host = without_scheme
        .split('/')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    host == "doubanio.com" || host.ends_with(".doubanio.com")
}

/// 豆瓣海报兜底代理（仅允许 *.doubanio.com 图片，限制 512KB，写入 Redis 缓存 24h）
pub fn proxy_poster(raw_url: &str) -> Result<Value, String> {
    let url = raw_url.trim();
    if !is_allowed_poster_url(url) {
        return Err("仅支持代理豆瓣海报域名".to_string());
    }

    let cache_key = format!("usdfan_cinema:img:{}", simple_hash(url));
    if let Some(cached_data_uri) = cache_get(&cache_key) {
        return Ok(json!({ "data_uri": cached_data_uri, "cached": true }));
    }

    let resp = host_call(
        "http.safe_fetch",
        &json!({
            "url": url,
            "method": "GET",
            "headers": {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
                "Referer": "https://movie.douban.com/"
            },
            "timeout_ms": 8000,
            "max_bytes": 524288,
            "response_encoding": "base64"
        }),
    )?;

    let status = resp["status"].as_u64().unwrap_or(0);
    if !(200..300).contains(&status) {
        return Err(format!("拉取海报失败（HTTP {}）", status));
    }

    let content_type = resp["headers"]["content-type"]
        .as_str()
        .unwrap_or("image/jpeg")
        .split(';')
        .next()
        .unwrap_or("image/jpeg")
        .trim()
        .to_ascii_lowercase();

    if !matches!(
        content_type.as_str(),
        "image/jpeg" | "image/jpg" | "image/png" | "image/webp" | "image/gif"
    ) {
        return Err("上游响应不是受支持的图片格式".to_string());
    }

    let b64 = resp["body"].as_str().unwrap_or("");
    if b64.is_empty() {
        return Err("海报内容为空".to_string());
    }
    let data_uri = format!("data:{};base64,{}", content_type, b64);
    cache_set(&cache_key, &data_uri, 86400);
    Ok(json!({ "data_uri": data_uri, "cached": false }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_douban_poster_host_strictly() {
        assert!(is_allowed_poster_url("https://img9.doubanio.com/view/photo/s_ratio_poster/public/p123.jpg"));
        assert!(!is_allowed_poster_url("https://evil-doubanio.com/a.jpg"));
        assert!(!is_allowed_poster_url("http://127.0.0.1/a.jpg"));
        assert!(!is_allowed_poster_url("javascript:alert(1)"));
    }
}
