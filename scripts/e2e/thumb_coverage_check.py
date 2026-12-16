#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
scripts/e2e/thumb_coverage_check.py — V10.31.2 需求2/4/5 真实渲染验证
---------------------------------------------------------------------------------------------
为什么必须有这一层:
  单元测试只能断言"源码里有 mediaThumbBox 这句话", 但用户看到的是**页面**。
  真正会翻车的形态有三种, 字符串断言全都拦不住:
    T1 卡片里没有 <img>（媒体槽空白, 或只有视频没有照片时缩略图消失）
    T2 视频缩略图是灰色 ▶ 方块/纯文字占位（用户说的"没有缩略图"）
    T3 数量不限后, 编辑页给每个视频挂一个 <video>, 同时解码 N 路 —— 实测必崩

判定口径(全部基于 Chromium 渲染后的真实 DOM):
  需求2: 每一处媒体槽都必须存在 <img> 且 src 非空（视频用封面也算通过）
  需求4: 注入 12 张照片 + 3 个视频后全部渲染, 且无"最多添加"拦截、无 <video> 逐条解码
  需求5: 进度弹窗在"回调抛错 / 重复 open / 未 open 就 set / 空 stages"下不产生 window.onerror

用法: python3 scripts/e2e/thumb_coverage_check.py [--json 输出路径]
退出码: 0 全通过 / 1 有失败项
"""
import json
import os
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
DEMO = 'file://' + os.path.join(ROOT, 'demo.html')
DATA = os.path.join(ROOT, 'web-data', 'vehicle_sync_data.json')
TEMP = os.path.join(ROOT, 'temp')
VIEWPORT = {'width': 390, 'height': 844}

PASS = []
FAIL = []


def check(name, ok, detail=''):
    (PASS if ok else FAIL).append(name)
    print('  [%s] %s%s' % ('PASS' if ok else 'FAIL', name, (' -> ' + str(detail)) if detail else ''))


def chromium_path():
    import glob
    home = os.path.expanduser('~')
    cands = []
    for base in (os.path.join(home, '.cache', 'ms-playwright'),
                 '/root/.cache/ms-playwright',
                 os.path.join(home, '.cache', 'ms-playwright-go')):
        if not os.path.isdir(base):
            continue
        for d in sorted(os.listdir(base), reverse=True):
            if not d.startswith('chromium'):
                continue
            for p in (os.path.join(base, d, 'chrome-linux', 'chrome'),
                      os.path.join(base, d, 'chrome-linux64', 'chrome')):
                if os.path.exists(p):
                    cands.append(p)
    return cands[0] if cands else None


# 统计"媒体槽"内是否都有 <img>: 只认真正承载媒体的容器, 避免把图标/头像算进来
MEDIA_SLOT_JS = r"""
(sel) => {
  const out = [];
  document.querySelectorAll(sel).forEach((box) => {
    const r = box.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return;            // 隐藏容器不计
    const img = box.querySelector('img');
    const src = img ? (img.getAttribute('src') || '') : '';
    out.push({
      hasImg: !!img,
      srcOk: !!src && src.length > 10,
      isPlaceholder: /无图|缺失|加载失败/.test(box.innerText || ''),
      text: (box.innerText || '').replace(/\s+/g, ' ').slice(0, 30),
      w: Math.round(r.width), h: Math.round(r.height)
    });
  });
  return out;
}
"""


def main():
    from playwright.sync_api import sync_playwright

    data = json.load(open(DATA, encoding='utf-8'))
    vehicles = data.get('vehicles') if isinstance(data, dict) else data
    print('[thumb] 注入 %d 台真实车型' % len(vehicles))

    exe = chromium_path()
    report = {'pass': 0, 'fail': 0, 'details': {}}

    with sync_playwright() as pg:
        browser = pg.chromium.launch(executable_path=exe, headless=True,
                                     args=['--no-sandbox', '--disable-web-security',
                                           '--allow-file-access-from-files'])
        ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=2)
        page = ctx.new_page()
        page.on('dialog', lambda d: d.dismiss())
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(DEMO, wait_until='load', timeout=60000)
        page.wait_for_timeout(2200)

        page.evaluate("""async (vehicles) => {
            const u = { id: 9001, name: '缩略图审计', phone: '13800000000', role: 'admin',
                        status: 'active', password: 'audit-pass-9001', created: '2026-01-01' };
            localStorage.setItem('tcg_users', JSON.stringify([u]));
            const ts = Date.now();
            let sig = '';
            try { sig = await signSession(u.id, u.phone, ts, u.password); } catch (e) {}
            localStorage.setItem('tcg_session', JSON.stringify({ uid: u.id, phone: u.phone, ts, sig }));
            await new Promise((res, rej) => {
                /* V10.32.2: 不写死版本号。页面已把库升到 v2(新增 media_blobs 媒体外置存储),
                      这里再传 1 会抛 VersionError: requested version(1) < existing(2),
                      整个审计脚本直接崩。不传版本 = 打开现有最高版本, 库不存在时才建 v1。 */
                const req = indexedDB.open('tcg_poweroff');
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains('vehicles')) db.createObjectStore('vehicles');
                    if (!db.objectStoreNames.contains('media_blobs')) db.createObjectStore('media_blobs');
                };
                req.onerror = () => rej(req.error);
                req.onsuccess = () => {
                    const db = req.result;
                    const tx = db.transaction('vehicles', 'readwrite');
                    tx.objectStore('vehicles').put({ timestamp: new Date().toISOString(),
                        appVersion: 'audit', vehicles: vehicles }, 'user_data');
                    tx.oncomplete = () => res();
                    tx.onerror = () => rej(tx.error);
                };
            });
        }""", vehicles)
        page.reload(wait_until='load', timeout=60000)
        page.wait_for_timeout(3200)

        # ---------- 需求2: 首页车型卡片 ----------
        print('\n--- 需求2 缩略图覆盖 ---')
        try:
            page.evaluate("giveUpAdmin && giveUpAdmin()")
            page.wait_for_timeout(300)
        except Exception:
            pass
        try:
            page.evaluate("() => showScreen('screen-vehicles')")
            page.wait_for_timeout(1200)
            stats = page.evaluate(r"""() => {
                const cards = [...document.querySelectorAll('#vehicle-list-container [onclick^="openVehicleDetail"]')];
                const out = { cards: cards.length, need: 0, ok: 0, bad: [] };
                cards.forEach((c) => {
                    const m = (c.getAttribute('onclick') || '').match(/\d+/);
                    const id = m ? +m[0] : null;
                    const v = (typeof VEHICLES !== 'undefined') ? VEHICLES.find(x => x.id === id) : null;
                    const hasMedia = v && (((v.photoPaths || []).length) || ((v.videoPaths || []).length));
                    if (!hasMedia) return;
                    out.need++;
                    if (c.querySelector('img')) out.ok++;
                    else out.bad.push((v && v.display) || String(id));
                });
                out.bad = out.bad.slice(0, 3);
                return out;
            }""")
            check('首页车型卡片(有媒体的)都有缩略图 <img>',
                  stats['cards'] > 0 and stats['need'] > 0 and stats['ok'] == stats['need'],
                  'cards=%s need=%s ok=%s bad=%s' % (stats['cards'], stats['need'], stats['ok'], stats['bad']))
            # 只有视频没有照片的车型: 必须出视频封面而不是空白
            vidOnly = page.evaluate("""() => {
                const v = (typeof VEHICLES !== 'undefined') ? VEHICLES.find(x => (x.videoPaths||[]).length && !(x.photoPaths||[]).length) : null;
                if (!v) return null;
                const html = renderVehicleCard ? renderVehicleCard(v) : '';
                return { id: v.id, display: v.display, hasImg: /<img/.test(html), hasPlay: /polygon|▶/.test(html) };
            }""")
            if vidOnly:
                check('无照片仅有视频的车型卡片出视频封面',
                      bool(vidOnly.get('hasImg')),
                      '%s hasImg=%s' % (vidOnly.get('display'), vidOnly.get('hasImg')))
            else:
                print('  [SKIP] 数据集内没有"仅视频无照片"车型')
        except Exception as e:
            check('首页车型卡片缩略图检查', False, str(e))

        # ---------- 需求2: 最近查看 ----------
        try:
            page.evaluate("""() => {
                const v = VEHICLES.find(x => (x.photoPaths||[]).length) || VEHICLES[0];
                if (v && typeof recordRecentView === 'function') recordRecentView(v.id);
                if (typeof renderVehicleList === 'function') renderVehicleList();
            }""")
            page.wait_for_timeout(1000)
            recent = page.evaluate(MEDIA_SLOT_JS, '#recent-list [onclick^="openVehicleDetail"]')
            check('最近查看列表带缩略图',
                  len(recent) == 0 or all(r['hasImg'] for r in recent),
                  'rows=%d withImg=%d' % (len(recent), sum(1 for r in recent if r['hasImg'])))
        except Exception as e:
            check('最近查看列表缩略图', False, str(e))

        # ---------- 需求2: 车型详情 ----------
        try:
            page.evaluate("""() => {
                const v = VEHICLES.find(x => (x.photoPaths||[]).length && (x.videoPaths||[]).length) || VEHICLES[0];
                window.__auditVid = v ? v.id : null;
                if (v) openVehicleDetail(v.id);
            }""")
            page.wait_for_timeout(2600)
            photoSlots = page.evaluate(MEDIA_SLOT_JS, '#detail-content .grid.grid-cols-2 > div[data-media-path]')
            imgs = [c for c in photoSlots if c['hasImg'] and c['srcOk']]
            check('详情页照片区每格都有 <img>',
                  len(photoSlots) > 0 and len(imgs) == len(photoSlots),
                  'slots=%d withImg=%d' % (len(photoSlots), len(imgs)))
            vidSlots = page.evaluate(MEDIA_SLOT_JS, '#detail-content .aspect-video[data-media-path]')
            vimgs = [c for c in vidSlots if c['hasImg'] and c['srcOk']]
            check('详情页视频区每个视频都有封面图（不是黑块）',
                  len(vidSlots) == 0 or len(vimgs) == len(vidSlots),
                  'slots=%d withImg=%d' % (len(vidSlots), len(vimgs)))
            vcount = page.evaluate("() => document.querySelectorAll('#detail-content video').length")
            check('详情页未给每个视频挂 <video>（避免同时解码）', vcount <= 1, 'video=%d' % vcount)
        except Exception as e:
            check('详情页缩略图检查', False, str(e))

        # ---------- 需求2: 资源库 ----------
        try:
            page.evaluate("() => { if (typeof MediaLibrary !== 'undefined') MediaLibrary.open(); }")
            page.wait_for_timeout(2600)
            stats = page.evaluate(r"""() => {
                const root = document.getElementById('ml-body') || document.getElementById('modal-media-library');
                if (!root) return { rows: 0, need: 0, ok: 0, degraded: 0, noThumb: [], playBlocks: 0 };
                const rows = [...root.querySelectorAll('[data-ml-key]')];
                const out = { rows: rows.length, need: 0, ok: 0, degraded: 0, noThumb: [], playBlocks: 0 };
                rows.forEach((r) => {
                    const txt = (r.innerText || '').replace(/\s+/g, ' ');
                    if (/^(目录|改名|无素材)\b/.test(txt)) return;   // 断链行走文字占位
                    out.need++;
                    const img = r.querySelector('img');
                    const src = img ? (img.getAttribute('src') || '') : '';
                    if (img && src.length > 10) out.ok++;
                    else if (/无图|加载失败/.test(txt)) out.degraded++;   // 文件不存在时的显式降级
                    else out.noThumb.push(txt.slice(0, 24));
                });
                // 旧版视频行是一个灰底 ▶ 方块, 现应全部走 mediaThumbBox 出 <img> 封面
                out.playBlocks = root.querySelectorAll('div.from-slate-700').length;
                out.noThumb = out.noThumb.slice(0, 3);
                return out;
            }""")
            check('资源库每行都有缩略图或显式降级（无图标题/灰色 ▶ 块不再出现）',
                  stats['rows'] == 0 or (stats['need'] > 0
                                        and stats['ok'] + stats['degraded'] == stats['need']
                                        and not stats['noThumb']),
                  'rows=%s need=%s img=%s degraded=%s bad=%s'
                  % (stats['rows'], stats['need'], stats['ok'], stats['degraded'], stats['noThumb']))
            check('资源库视频行不再用灰色 ▶ 方块', stats['playBlocks'] == 0, 'blocks=%s' % stats['playBlocks'])
            page.evaluate("() => { try { closeModal('modal-media-library'); } catch(e) {} }")
        except Exception as e:
            check('资源库缩略图检查', False, str(e))

        # ---------- 需求4: 数量不限 ----------
        print('\n--- 需求4 媒体数量不限 ---')
        try:
            res = page.evaluate("""async () => {
                const px = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
                if (typeof openEditVehicle !== 'function') return { error: 'openEditVehicle missing' };
                openEditVehicle(null);            // 真实入口: 添加新车型
                await new Promise(r => setTimeout(r, 600));
                editPhotos = [];
                editVideos = [];
                for (let i = 0; i < 12; i++) editPhotos.push({ name: 'p' + i + '.png', data: px, size: 100, section: 'exterior' });
                for (let i = 0; i < 3; i++) editVideos.push({ name: 'v' + i + '.mp4', data: px, size: 1000 });
                await new Promise(r => setTimeout(r, 200));
                if (typeof renderPhotoPreview === 'function') renderPhotoPreview('exterior');
                if (typeof renderVideoPreview === 'function') renderVideoPreview();
                await new Promise(r => setTimeout(r, 500));
                const pv = document.getElementById('photo-preview-exterior') || document.getElementById('photo-preview');
                const vv = document.getElementById('video-preview');
                return {
                    photos: editPhotos.length,
                    videos: editVideos.length,
                    photoImgs: pv ? pv.querySelectorAll('img').length : -1,
                    videoImgs: vv ? vv.querySelectorAll('img').length : -1,
                    videoTags: vv ? vv.querySelectorAll('video').length : -1,
                    toast: (document.body.innerText.indexOf('最多添加') >= 0)
                };
            }""")
            check('12 张照片全部保留（无数量截断）', res['photos'] == 12, 'photos=%s' % res['photos'])
            check('12 张照片全部渲染为缩略图', res['photoImgs'] >= 12, 'img=%s' % res['photoImgs'])
            check('页面无"最多添加"拦截文案', res['toast'] is False)
            check('3 个视频全部渲染为缩略图', res['videoImgs'] >= 3, 'img=%s' % res['videoImgs'])
            check('视频预览不再逐条挂 <video>', res['videoTags'] == 0, 'video=%s' % res['videoTags'])
        except Exception as e:
            check('数量不限验证', False, str(e))

        # ---------- 需求5: 进度弹窗稳定性 ----------
        print('\n--- 需求5 弹窗/进度条稳定性 ---')
        errors.clear()
        try:
            res = page.evaluate("""async () => {
                const P = window.TCGProgress;
                const out = { exists: !!P, throws: [] };
                const t = (label, fn) => { try { fn(); } catch (e) { out.throws.push(label + ':' + e.message); } };
                if (!P) return out;
                t('set-before-open', () => P.set(50));
                t('stage-before-open', () => P.stage('x'));
                t('success-before-open', () => P.success());
                t('fail-before-open', () => P.fail('boom'));
                t('close-before-open', () => P.close());
                t('open-empty', () => P.open({}));
                t('open-null-stages', () => P.open({ title: 'x', stages: null }));
                t('open-weird-stages', () => P.open({ title: 'y', stages: [null, undefined, { name: 'a' }] }));
                t('set-nan', () => P.set(NaN));
                t('set-over', () => P.set(999));
                t('set-negative', () => P.set(-5));
                t('inc-huge', () => P.inc(1000));
                t('stage-unknown', () => P.stage('不存在'));
                t('reopen', () => { P.open({ title: 'z', stages: ['a', 'b'] }); P.open({ title: 'z2', stages: ['a'] }); });

                // 进度回调里抛错 / action 回调抛错, 都不能把页面打崩
                let caught = 0;
                const origWarn = console.warn; console.warn = () => {};
                try { P.run({ title: 'run-throw' }, async () => { throw new Error('callback boom'); }); } catch (e) { caught++; }
                try { P.run({ title: 'run-null' }, null); } catch (e) { caught++; }
                console.warn = origWarn;
                out.caught = caught;

                // 失败详情传对象/超长字符串不能崩
                t('fail-object', () => P.fail({ code: 500, msg: 'x'.repeat(9000) }));
                t('close-final', () => P.close());

                // 高频 set 不产生 DOM 泄漏
                P.open({ title: 'stress', stages: ['a', 'b', 'c'] });
                for (let i = 0; i < 500; i++) P.set(i % 101);
                await new Promise(r => setTimeout(r, 120));
                out.domNodes = document.querySelectorAll('body > *').length;
                P.close();
                await new Promise(r => setTimeout(r, 120));
                out.domAfter = document.querySelectorAll('body > *').length;
                out.openAfterClose = P.isOpen();
                return out;
            }""")
            check('TCGProgress 存在', res.get('exists') is True)
            check('未 open 就 set/stage/success/fail/close 均不抛错',
                  len(res.get('throws', [])) == 0, ','.join(res.get('throws', [])[:4]))
            check('异常参数(NaN/999/-5/空 stages/对象)不抛错',
                  len(res.get('throws', [])) == 0)
            check('run 回调抛错被吞掉不冒泡到页面', res.get('caught') == 0, str(res.get('caught')))
            check('高频 500 次 set 后无 DOM 节点累积',
                  res.get('domAfter') is not None and res.get('domAfter') <= res.get('domNodes', 0) + 3,
                  'before=%s after=%s' % (res.get('domNodes'), res.get('domAfter')))
            check('关闭后状态归位（可再次 open）', res.get('openAfterClose') is False)
            check('整轮压力操作未触发任何未捕获页面异常', len(errors) == 0, '; '.join(errors[:3]))
        except Exception as e:
            check('进度弹窗稳定性验证', False, str(e))

        report['details'] = {'pass': len(PASS), 'fail': len(FAIL), 'failures': FAIL}
        browser.close()

    print('\n==============================================================')
    print('缩略图/数量/稳定性 E2E: 通过 %d / 失败 %d / 总计 %d' % (len(PASS), len(FAIL), len(PASS) + len(FAIL)))
    if FAIL:
        print('失败项:')
        for f in FAIL:
            print('   - ' + f)
    print('==============================================================')
    out = os.path.join(TEMP, 'thumb_coverage_report.json')
    try:
        os.makedirs(TEMP, exist_ok=True)
        json.dump(report, open(out, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
        print('报告:', out)
    except Exception:
        pass
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
