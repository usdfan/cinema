import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { cleanM3u8, resolveUrl } = require('../frontend/adfilter.js');

test('strips real lzzy ppvod-ad-injected repeated blocks', () => {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6'];
    for (let i = 0; i < 40; i++) {
        lines.push('#EXTINF:4.000000,');
        lines.push(`4ba8a87f075000${String(i).padStart(3, '0')}.ts`);
    }
    lines.push('# ppvod-ad-injected v1');
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 0; i < 6; i++) {
        lines.push('#EXTINF:4,');
        lines.push(`/20261003/84_9109598f/2000k/hls/751808405d700000${i}.ts`);
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 40; i < 80; i++) {
        lines.push('#EXTINF:4.000000,');
        lines.push(`4ba8a87f075000${String(i).padStart(3, '0')}.ts`);
    }
    lines.push('# ppvod-ad-injected v1');
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 0; i < 6; i++) {
        lines.push('#EXTINF:4,');
        lines.push(`/20261003/84_9109598f/2000k/hls/751808405d700000${i}.ts`);
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 80; i < 110; i++) {
        lines.push('#EXTINF:4.000000,');
        lines.push(`4ba8a87f075000${String(i).padStart(3, '0')}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');

    const res = cleanM3u8(
        lines.join('\n'),
        'https://lzv34.com/20261205/16996_e208a2ca/2000k/hls/index.m3u8',
        'smart',
        true
    );

    assert.equal(res.stats.removedBlocks, 2);
    assert.equal(res.stats.removedSegments, 12);
    assert.equal(res.stats.removedSeconds, 48);
    assert.equal(res.stats.fallbackGuard, false);
    assert.ok(!res.m3u8.includes('84_9109598f'));
    assert.ok(!res.m3u8.includes('#EXT-X-DISCONTINUITY'));
    assert.ok(res.m3u8.includes('https://lzv34.com/20261205/16996_e208a2ca/2000k/hls/4ba8a87f075000109.ts'));
});

test('strips real bfzy /video/adjump/ ad splice in both smart and gentle mode', () => {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
    for (let i = 0; i < 50; i++) {
        lines.push('#EXTINF:3,');
        lines.push(`${String(i).padStart(7, '0')}.ts`);
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 0; i < 8; i++) {
        lines.push('#EXTINF:3,');
        lines.push(`/video/adjump/time/1793281984887000000${i}.ts`);
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 50; i < 100; i++) {
        lines.push('#EXTINF:3,');
        lines.push(`${String(i).padStart(7, '0')}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');

    const base = 'https://v.fengbao14.com/video/riluoshifenshuoaini2/4b41c02c7c40/index.m3u8';
    const smart = cleanM3u8(lines.join('\n'), base, 'smart', false);
    const gentle = cleanM3u8(lines.join('\n'), base, 'gentle', false);

    assert.equal(smart.stats.removedBlocks, 1);
    assert.equal(smart.stats.removedSegments, 8);
    assert.equal(gentle.stats.removedBlocks, 1);
    assert.ok(!gentle.m3u8.includes('adjump'));
});

test('strips real mdzy foreign-dir ad with METHOD=NONE while preserving main AES-128 key', () => {
    const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"'
    ];
    for (let i = 0; i < 60; i++) {
        lines.push('#EXTINF:3,');
        lines.push(`https://bf.modujx17.com/20261206/eXnlssMU/2320kb/hls/main${i}.ts`);
    }
    lines.push('#EXT-X-DISCONTINUITY');
    lines.push('#EXT-X-KEY:METHOD=NONE');
    for (let i = 0; i < 6; i++) {
        lines.push('#EXTINF:3,');
        lines.push(`/20261119/scO5af3x/10137kb/hls/ad${i}.ts`);
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 60; i < 120; i++) {
        lines.push('#EXTINF:3,');
        lines.push(`https://bf.modujx17.com/20261206/eXnlssMU/2320kb/hls/main${i}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');

    const res = cleanM3u8(
        lines.join('\n'),
        'https://play.modujx17.com/20261206/eXnlssMU/2320kb/hls/index.m3u8',
        'smart',
        true
    );

    assert.equal(res.stats.removedBlocks, 1);
    assert.equal(res.stats.removedSegments, 6);
    assert.ok(!res.m3u8.includes('METHOD=NONE'));
    assert.ok(res.m3u8.includes('URI="https://play.modujx17.com/20261206/eXnlssMU/2320kb/hls/enc.key"'));
});

test('preserves clean snzy stream untouched and respects off mode', () => {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
    for (let i = 0; i < 30; i++) {
        lines.push('#EXTINF:2,');
        lines.push(`https://snv15.tscjzy.com/202612/07/abc/hls/seg${i}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');

    const res = cleanM3u8(lines.join('\n'), 'https://v15.rstu6.com/index.m3u8', 'smart', false);
    assert.equal(res.stats.removedBlocks, 0);
    assert.equal(res.stats.totalSegmentsBefore, 30);
    assert.equal(res.stats.totalSegmentsAfter, 30);
});

test('safety guardrail aborts removal when >30% of duration would be stripped', () => {
    const lines = ['#EXTM3U'];
    for (let i = 0; i < 6; i++) {
        lines.push('#EXTINF:5,');
        lines.push(`/partA/a${i}.ts`);
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 0; i < 5; i++) {
        lines.push('#EXTINF:5,');
        lines.push(`/partB/b${i}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');

    const res = cleanM3u8(lines.join('\n'), 'https://cdn.example.com/v/index.m3u8', 'smart', false);
    assert.equal(res.stats.fallbackGuard, true);
    assert.equal(res.stats.removedSegments, 0);
    assert.ok(res.m3u8.includes('/partB/b4.ts'));
});

test('resolves relative URLs accurately', () => {
    assert.equal(
        resolveUrl('https://cdn.example.com/a/b/index.m3u8', '../k/1.key'),
        'https://cdn.example.com/a/k/1.key'
    );
});
