use std::collections::HashMap;
use serde_json::{json, Value};

use crate::{host_call, is_http_url, url_resolve};

#[derive(Clone, Debug, PartialEq)]
pub struct AdCleanStats {
    pub mode: String,
    pub removed_blocks: usize,
    pub removed_segments: usize,
    pub removed_seconds: f64,
    pub total_segments_before: usize,
    pub total_segments_after: usize,
    pub fallback_guard: bool,
}

#[derive(Clone, Debug)]
pub struct CleanM3u8Result {
    pub m3u8: String,
    pub is_master: bool,
    pub stats: AdCleanStats,
}

#[derive(Clone, Debug)]
struct MediaSegment {
    prefix_tags: Vec<String>,
    extinf_line: String,
    duration: f64,
    raw_uri: String,
    resolved_uri: String,
    dir_sig: String,
    filename: String,
}

#[derive(Clone, Debug)]
struct DiscontinuityBlock {
    block_tags: Vec<String>,
    segments: Vec<MediaSegment>,
    total_duration: f64,
    dominant_dir: String,
    has_key_none: bool,
    has_explicit_ad_comment: bool,
    has_ad_path_keyword: bool,
    fingerprint: String,
}

const AD_COMMENT_MARKERS: &[&str] = &[
    "ppvod-ad-injected",
    "ad-injected",
    "ad_injected",
    "ad-insert",
    "guanggao",
];

const AD_PATH_MARKERS: &[&str] = &[
    "/adjump/",
    "/adjump",
    "/ad_ts/",
    "/ads/",
    "/ad/",
    "/advert/",
    "/guanggao/",
    "adjump",
    "guanggao",
];

fn extract_dir_and_name(resolved_url: &str) -> (String, String) {
    let clean = resolved_url
        .split('?')
        .next()
        .unwrap_or(resolved_url)
        .split('#')
        .next()
        .unwrap_or(resolved_url);
    match clean.rfind('/') {
        Some(idx) => (clean[..=idx].to_string(), clean[idx + 1..].to_string()),
        None => (String::new(), clean.to_string()),
    }
}

fn parse_extinf_duration(line: &str) -> f64 {
    let rest = line
        .strip_prefix("#EXTINF:")
        .unwrap_or("")
        .split(',')
        .next()
        .unwrap_or("0")
        .trim();
    rest.parse::<f64>().unwrap_or(0.0).max(0.0)
}

fn rewrite_uri_attribute(line: &str, base_url: &str) -> String {
    let marker = "URI=\"";
    let Some(start_pos) = line.find(marker) else {
        return line.to_string();
    };
    let uri_start = start_pos + marker.len();
    let Some(rel_end) = line[uri_start..].find('"') else {
        return line.to_string();
    };
    let uri_end = uri_start + rel_end;
    let raw_uri = &line[uri_start..uri_end];
    if raw_uri.is_empty() {
        return line.to_string();
    }
    let abs = url_resolve(base_url, raw_uri);
    format!("{}{}{}", &line[..uri_start], abs, &line[uri_end..])
}

fn looks_like_ad_path(uri: &str) -> bool {
    let lower = uri.to_ascii_lowercase();
    AD_PATH_MARKERS.iter().any(|m| lower.contains(m))
}

fn looks_like_ad_comment(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    AD_COMMENT_MARKERS.iter().any(|m| lower.contains(m))
}

fn filename_prefix_signature(name: &str) -> String {
    let stem = name.rsplit_once('.').map(|(a, _)| a).unwrap_or(name);
    let trimmed = stem.trim_end_matches(|c: char| c.is_ascii_digit());
    if trimmed.len() >= 4 {
        trimmed.chars().take(12).collect()
    } else if stem.len() >= 4 && stem.chars().all(|c| c.is_ascii_digit()) {
        "__NUMERIC__".to_string()
    } else {
        String::new()
    }
}

fn resolve_master_playlist(content: &str, base_url: &str) -> (String, Option<String>) {
    let lines: Vec<&str> = content.lines().collect();
    let mut out = Vec::with_capacity(lines.len());
    let mut best_bw: i64 = -1;
    let mut best_url: Option<String> = None;
    let mut pending_bw: Option<i64> = None;

    for raw in lines {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-STREAM-INF:") {
            let bw = line
                .split(',')
                .find_map(|part| {
                    let p = part.trim();
                    p.strip_prefix("BANDWIDTH=").and_then(|v| v.parse::<i64>().ok())
                })
                .unwrap_or(0);
            pending_bw = Some(bw);
            out.push(line.to_string());
            continue;
        }
        if line.starts_with('#') {
            if line.contains("URI=\"") {
                out.push(rewrite_uri_attribute(line, base_url));
            } else {
                out.push(line.to_string());
            }
            continue;
        }
        let resolved = url_resolve(base_url, line);
        if let Some(bw) = pending_bw.take() {
            if bw > best_bw || best_url.is_none() {
                best_bw = bw;
                best_url = Some(resolved.clone());
            }
        } else if best_url.is_none() {
            best_url = Some(resolved.clone());
        }
        out.push(resolved);
    }

    (out.join("\n"), best_url)
}

/// 纯函数 M3U8 清洗引擎（与前端 `frontend/adfilter.js` 规则 100% 对齐）
pub fn clean_m3u8(content: &str, base_url: &str, mode: &str, resolve_urls: bool) -> CleanM3u8Result {
    let effective_mode = match mode {
        "gentle" | "off" => mode,
        _ => "smart",
    };

    if content.contains("#EXT-X-STREAM-INF:") {
        let (rewritten, _) = if resolve_urls {
            resolve_master_playlist(content, base_url)
        } else {
            (content.to_string(), None)
        };
        return CleanM3u8Result {
            m3u8: rewritten,
            is_master: true,
            stats: AdCleanStats {
                mode: effective_mode.to_string(),
                removed_blocks: 0,
                removed_segments: 0,
                removed_seconds: 0.0,
                total_segments_before: 0,
                total_segments_after: 0,
                fallback_guard: false,
            },
        };
    }

    let mut header_lines: Vec<String> = Vec::new();
    let mut blocks: Vec<DiscontinuityBlock> = Vec::new();
    let mut footer_lines: Vec<String> = Vec::new();

    let mut in_segments = false;
    let mut cur_comments: Vec<String> = Vec::new();
    let mut cur_block_tags: Vec<String> = Vec::new();
    let mut cur_segments: Vec<MediaSegment> = Vec::new();
    let mut pending_seg_tags: Vec<String> = Vec::new();
    let mut pending_extinf: Option<String> = None;

    let flush_block = |blocks: &mut Vec<DiscontinuityBlock>,
                       cur_comments: &mut Vec<String>,
                       cur_block_tags: &mut Vec<String>,
                       cur_segments: &mut Vec<MediaSegment>| {
        if cur_segments.is_empty() {
            return;
        }
        let mut dir_durations: HashMap<String, f64> = HashMap::new();
        let mut total_dur = 0.0;
        let mut has_ad_path = false;
        let mut fp_parts: Vec<String> = Vec::with_capacity(cur_segments.len());

        for seg in cur_segments.iter() {
            total_dur += seg.duration;
            *dir_durations.entry(seg.dir_sig.clone()).or_insert(0.0) += seg.duration;
            if looks_like_ad_path(&seg.raw_uri) || looks_like_ad_path(&seg.resolved_uri) {
                has_ad_path = true;
            }
            fp_parts.push(seg.raw_uri.clone());
        }

        let dominant_dir = dir_durations
            .into_iter()
            .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
            .map(|(k, _)| k)
            .unwrap_or_default();

        let has_key_none = cur_block_tags
            .iter()
            .any(|t| t.starts_with("#EXT-X-KEY:") && t.contains("METHOD=NONE"));
        let has_explicit_ad_comment = cur_comments.iter().any(|c| looks_like_ad_comment(c));
        cur_comments.clear();

        blocks.push(DiscontinuityBlock {
            block_tags: std::mem::take(cur_block_tags),
            segments: std::mem::take(cur_segments),
            total_duration: total_dur,
            dominant_dir,
            has_key_none,
            has_explicit_ad_comment,
            has_ad_path_keyword: has_ad_path,
            fingerprint: fp_parts.join("|"),
        });
    };

    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }

        if line == "#EXT-X-ENDLIST" {
            flush_block(&mut blocks, &mut cur_comments, &mut cur_block_tags, &mut cur_segments);
            footer_lines.push(line.to_string());
            continue;
        }

        if line == "#EXT-X-DISCONTINUITY" {
            if in_segments {
                flush_block(&mut blocks, &mut cur_comments, &mut cur_block_tags, &mut cur_segments);
                while let Some(tag) = pending_seg_tags.pop() {
                    if tag.starts_with('#') && !tag.starts_with("#EXT") {
                        cur_comments.push(tag);
                    } else {
                        cur_block_tags.push(tag);
                    }
                }
                cur_comments.reverse();
                cur_block_tags.reverse();
            }
            continue;
        }

        if line.starts_with("#EXTINF:") {
            in_segments = true;
            pending_extinf = Some(line.to_string());
            continue;
        }

        if line.starts_with('#') {
            let processed = if resolve_urls && line.contains("URI=\"") {
                rewrite_uri_attribute(line, base_url)
            } else {
                line.to_string()
            };

            if !in_segments {
                if !line.starts_with("#EXT") {
                    cur_comments.push(processed);
                } else {
                    header_lines.push(processed);
                }
            } else if cur_segments.is_empty() && pending_extinf.is_none() {
                if !line.starts_with("#EXT") {
                    cur_comments.push(processed);
                } else {
                    cur_block_tags.push(processed);
                }
            } else {
                pending_seg_tags.push(processed);
            }
            continue;
        }

        // Media segment URI line
        if let Some(extinf) = pending_extinf.take() {
            let duration = parse_extinf_duration(&extinf);
            let resolved_uri = url_resolve(base_url, line);
            let (dir_sig, filename) = extract_dir_and_name(&resolved_uri);
            cur_segments.push(MediaSegment {
                prefix_tags: std::mem::take(&mut pending_seg_tags),
                extinf_line: extinf,
                duration,
                raw_uri: line.to_string(),
                resolved_uri,
                dir_sig,
                filename,
            });
        }
    }

    flush_block(&mut blocks, &mut cur_comments, &mut cur_block_tags, &mut cur_segments);

    let total_segments_before: usize = blocks.iter().map(|b| b.segments.len()).sum();
    let total_duration_before: f64 = blocks.iter().map(|b| b.total_duration).sum();

    if total_segments_before == 0 || blocks.len() <= 1 || effective_mode == "off" {
        let m3u8 = rebuild_playlist(&header_lines, &blocks, &vec![true; blocks.len()], &footer_lines, resolve_urls);
        return CleanM3u8Result {
            m3u8,
            is_master: false,
            stats: AdCleanStats {
                mode: effective_mode.to_string(),
                removed_blocks: 0,
                removed_segments: 0,
                removed_seconds: 0.0,
                total_segments_before,
                total_segments_after: total_segments_before,
                fallback_guard: false,
            },
        };
    }

    // 计算全片主目录签名、主文件名前缀与重复块计数
    let mut global_dir_dur: HashMap<String, f64> = HashMap::new();
    let mut global_prefix_dur: HashMap<String, f64> = HashMap::new();
    let mut fp_counts: HashMap<String, usize> = HashMap::new();

    for b in &blocks {
        *fp_counts.entry(b.fingerprint.clone()).or_insert(0) += 1;
        for seg in &b.segments {
            *global_dir_dur.entry(seg.dir_sig.clone()).or_insert(0.0) += seg.duration;
            let pfx = filename_prefix_signature(&seg.filename);
            if !pfx.is_empty() {
                *global_prefix_dur.entry(pfx).or_insert(0.0) += seg.duration;
            }
        }
    }

    let (dominant_dir, dominant_dir_dur) = global_dir_dur
        .into_iter()
        .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
        .unwrap_or_else(|| (String::new(), 0.0));

    let dominant_dir_ratio = if total_duration_before > 0.0 {
        dominant_dir_dur / total_duration_before
    } else {
        0.0
    };

    let (dominant_prefix, dominant_prefix_dur) = global_prefix_dur
        .into_iter()
        .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
        .unwrap_or_else(|| (String::new(), 0.0));
    let has_strong_prefix =
        !dominant_prefix.is_empty() && total_duration_before > 0.0 && (dominant_prefix_dur / total_duration_before) >= 0.55;

    let mut keep = vec![true; blocks.len()];
    let mut removed_blocks = 0usize;
    let mut removed_segments = 0usize;
    let mut removed_seconds = 0.0f64;

    for (idx, b) in blocks.iter().enumerate() {
        let is_repeated = fp_counts.get(&b.fingerprint).copied().unwrap_or(0) >= 2;
        let is_foreign_dir = dominant_dir_ratio >= 0.50 && b.dominant_dir != dominant_dir;
        let is_short_ad_len = b.total_duration <= 90.0 && b.segments.len() <= 30;

        let mut is_ad = false;

        // 1. 高确定性规则（smart 与 gentle 共同生效）
        if b.has_explicit_ad_comment && b.total_duration <= 120.0 {
            is_ad = true;
        } else if b.has_ad_path_keyword && b.total_duration <= 120.0 {
            is_ad = true;
        } else if is_repeated && is_foreign_dir && b.total_duration <= 65.0 && b.segments.len() <= 24 {
            is_ad = true;
        }

        // 2. 智能启发式规则（仅 smart 生效）
        if !is_ad && effective_mode == "smart" {
            if is_foreign_dir && is_short_ad_len {
                is_ad = true;
            } else if idx > 0
                && idx + 1 < blocks.len()
                && b.total_duration <= 35.0
                && b.segments.len() <= 12
            {
                let block_pfx = b
                    .segments
                    .first()
                    .map(|s| filename_prefix_signature(&s.filename))
                    .unwrap_or_default();
                let prefix_mismatch = has_strong_prefix && block_pfx != dominant_prefix;
                if b.has_key_none || prefix_mismatch {
                    is_ad = true;
                }
            }
        }

        if is_ad {
            keep[idx] = false;
            removed_blocks += 1;
            removed_segments += b.segments.len();
            removed_seconds += b.total_duration;
        }
    }

    let remaining_segments = total_segments_before.saturating_sub(removed_segments);
    let removed_ratio = if total_duration_before > 0.0 {
        removed_seconds / total_duration_before
    } else {
        0.0
    };

    // 防误杀安全阀：若拟切除比例 > 30% 或剩余切片不足 3 个，回退全量保留
    let fallback_guard = removed_blocks > 0 && (removed_ratio > 0.30 || remaining_segments < 3);
    if fallback_guard {
        keep.fill(true);
        removed_blocks = 0;
        removed_segments = 0;
        removed_seconds = 0.0;
    }

    let m3u8 = rebuild_playlist(&header_lines, &blocks, &keep, &footer_lines, resolve_urls);
    CleanM3u8Result {
        m3u8,
        is_master: false,
        stats: AdCleanStats {
            mode: effective_mode.to_string(),
            removed_blocks,
            removed_segments,
            removed_seconds: (removed_seconds * 10.0).round() / 10.0,
            total_segments_before,
            total_segments_after: total_segments_before.saturating_sub(removed_segments),
            fallback_guard,
        },
    }
}

fn rebuild_playlist(
    header_lines: &[String],
    blocks: &[DiscontinuityBlock],
    keep: &[bool],
    footer_lines: &[String],
    resolve_urls: bool,
) -> String {
    let mut out: Vec<String> = Vec::new();
    for h in header_lines {
        out.push(h.clone());
    }

    let mut emitted_any = false;
    let mut prev_kept_dir: Option<&str> = None;

    for (idx, b) in blocks.iter().enumerate() {
        if !keep.get(idx).copied().unwrap_or(true) {
            continue;
        }

        // 仅当相邻保留块目录签名不同（真实多段拼接）时才保留 #EXT-X-DISCONTINUITY
        if emitted_any {
            if let Some(prev_dir) = prev_kept_dir {
                if prev_dir != b.dominant_dir {
                    out.push("#EXT-X-DISCONTINUITY".to_string());
                }
            }
        }

        for t in &b.block_tags {
            out.push(t.clone());
        }

        for seg in &b.segments {
            for t in &seg.prefix_tags {
                if !looks_like_ad_comment(t) {
                    out.push(t.clone());
                }
            }
            out.push(seg.extinf_line.clone());
            if resolve_urls {
                out.push(seg.resolved_uri.clone());
            } else {
                out.push(seg.raw_uri.clone());
            }
        }

        emitted_any = true;
        prev_kept_dir = Some(&b.dominant_dir);
    }

    if footer_lines.is_empty() {
        out.push("#EXT-X-ENDLIST".to_string());
    } else {
        for f in footer_lines {
            out.push(f.clone());
        }
    }

    out.join("\n")
}

/// 后端零带宽 M3U8 文本清洗代理动作：
/// 仅拉取文本清单（最多跟随 1 跳 Master -> Variant），将全部 TS/KEY/MAP 重写为绝对 CDN URL，
/// 浏览器仍直连原始视频 CDN 拉取 TS，不占用站点服务器视频带宽。
pub fn fetch_and_clean_m3u8(raw_url: &str, mode: &str) -> Result<Value, String> {
    let url = raw_url.trim();
    if !is_http_url(url) {
        return Err("无效的 M3U8 地址".to_string());
    }

    let first = fetch_m3u8_text(url)?;
    let (final_url, body) = if first.1.contains("#EXT-X-STREAM-INF:") {
        let (_, variant_opt) = resolve_master_playlist(&first.1, &first.0);
        if let Some(variant_url) = variant_opt {
            if is_http_url(&variant_url) {
                fetch_m3u8_text(&variant_url).unwrap_or(first)
            } else {
                first
            }
        } else {
            first
        }
    } else {
        first
    };

    let cleaned = clean_m3u8(&body, &final_url, mode, true);
    Ok(json!({
        "m3u8": cleaned.m3u8,
        "final_url": final_url,
        "is_master": cleaned.is_master,
        "stats": {
            "mode": cleaned.stats.mode,
            "removed_blocks": cleaned.stats.removed_blocks,
            "removed_segments": cleaned.stats.removed_segments,
            "removed_seconds": cleaned.stats.removed_seconds,
            "total_segments_before": cleaned.stats.total_segments_before,
            "total_segments_after": cleaned.stats.total_segments_after,
            "fallback_guard": cleaned.stats.fallback_guard
        }
    }))
}

fn fetch_m3u8_text(url: &str) -> Result<(String, String), String> {
    let resp = host_call(
        "http.safe_fetch",
        &json!({
            "url": url,
            "method": "GET",
            "headers": {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
                "Accept": "application/vnd.apple.mpegurl, application/x-mpegURL, text/plain, */*"
            },
            "timeout_ms": 10000,
            "max_bytes": 2097152
        }),
    )?;

    let status = resp["status"].as_u64().unwrap_or(0);
    if !(200..300).contains(&status) {
        return Err(format!("拉取 M3U8 失败（HTTP {}）", status));
    }
    let body = resp["body"].as_str().unwrap_or("").to_string();
    if !body.contains("#EXTM3U") {
        return Err("上游返回内容不是有效的 M3U8 播放列表".to_string());
    }
    let final_url = resp["url"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(url)
        .to_string();
    Ok((final_url, body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_lzzy_ppvod_injected_ads() {
        let mut lines = vec![
            "#EXTM3U".to_string(),
            "#EXT-X-VERSION:3".to_string(),
            "#EXT-X-TARGETDURATION:6".to_string(),
        ];
        for i in 0..40 {
            lines.push("#EXTINF:4.0,".to_string());
            lines.push(format!("4ba8a87f075000{:03}.ts", i));
        }
        lines.push("# ppvod-ad-injected v1".to_string());
        lines.push("#EXT-X-DISCONTINUITY".to_string());
        for i in 0..6 {
            lines.push("#EXTINF:4,".to_string());
            lines.push(format!("/20261003/84_9109598f/2000k/hls/751808405d700000{}.ts", i));
        }
        lines.push("#EXT-X-DISCONTINUITY".to_string());
        for i in 40..80 {
            lines.push("#EXTINF:4.0,".to_string());
            lines.push(format!("4ba8a87f075000{:03}.ts", i));
        }
        lines.push("#EXT-X-ENDLIST".to_string());

        let m3u8 = lines.join("\n");
        let res = clean_m3u8(
            &m3u8,
            "https://lzv34.com/20261205/16996_e208a2ca/2000k/hls/index.m3u8",
            "smart",
            true,
        );
        assert_eq!(res.stats.removed_blocks, 1);
        assert_eq!(res.stats.removed_segments, 6);
        assert!(!res.m3u8.contains("84_9109598f"));
        assert!(!res.m3u8.contains("#EXT-X-DISCONTINUITY"));
        assert!(res.m3u8.contains("https://lzv34.com/20261205/16996_e208a2ca/2000k/hls/4ba8a87f075000079.ts"));
    }

    #[test]
    fn strips_bfzy_adjump_and_mdzy_key_none_ads() {
        let mut lines = vec![
            "#EXTM3U".to_string(),
            "#EXT-X-VERSION:3".to_string(),
            "#EXT-X-KEY:METHOD=AES-128,URI=\"key.key\"".to_string(),
        ];
        for i in 0..50 {
            lines.push("#EXTINF:3,".to_string());
            lines.push(format!("https://bf.modujx17.com/20261206/eXnlssMU/2320kb/hls/seg{:03}.ts", i));
        }
        lines.push("#EXT-X-DISCONTINUITY".to_string());
        lines.push("#EXT-X-KEY:METHOD=NONE".to_string());
        for i in 0..5 {
            lines.push("#EXTINF:3,".to_string());
            lines.push(format!("/20261119/scO5af3x/10137kb/hls/ad{}.ts", i));
        }
        lines.push("#EXT-X-DISCONTINUITY".to_string());
        for i in 50..100 {
            lines.push("#EXTINF:3,".to_string());
            lines.push(format!("https://bf.modujx17.com/20261206/eXnlssMU/2320kb/hls/seg{:03}.ts", i));
        }
        lines.push("#EXT-X-ENDLIST".to_string());

        let res = clean_m3u8(
            &lines.join("\n"),
            "https://play.modujx17.com/20261206/eXnlssMU/2320kb/hls/index.m3u8",
            "smart",
            true,
        );
        assert_eq!(res.stats.removed_blocks, 1);
        assert_eq!(res.stats.removed_segments, 5);
        assert!(!res.m3u8.contains("METHOD=NONE"));
        assert!(res.m3u8.contains("URI=\"https://play.modujx17.com/20261206/eXnlssMU/2320kb/hls/key.key\""));
    }

    #[test]
    fn safety_guard_prevents_over_stripping() {
        let mut lines = vec!["#EXTM3U".to_string()];
        for i in 0..6 {
            lines.push("#EXTINF:5,".to_string());
            lines.push(format!("/main/a{}.ts", i));
        }
        lines.push("#EXT-X-DISCONTINUITY".to_string());
        for i in 0..5 {
            lines.push("#EXTINF:5,".to_string());
            lines.push(format!("/part2/b{}.ts", i));
        }
        lines.push("#EXT-X-ENDLIST".to_string());

        let res = clean_m3u8(&lines.join("\n"), "https://cdn.example.com/v/index.m3u8", "smart", false);
        assert!(res.stats.fallback_guard);
        assert_eq!(res.stats.removed_segments, 0);
        assert!(res.m3u8.contains("/part2/b4.ts"));
    }
}
