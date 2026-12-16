#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
scripts/e2e/touch_swipe_check.py — 真实触摸滑动验证 (V10.31.1, 用户第14条补验)
---------------------------------------------------------------------------------------------
背景: 用户第14条「车型界面有的控件无法左右滑动, 只能点击」。修复分两层:
      1) css/app.css 的 .scroll-x / .scroll-y.overflow-x-auto 解冲突;
      2) js/03-vehicles.js 左边缘右滑返回手势。
      真机(Android WebView)当前无 adb 设备可接, 因此用 Chromium 移动视口 + CDP 真实
      触摸事件(Input.dispatchTouchEvent / synthesizeScrollGesture)复现手指动作,
      用"滑动后 scrollLeft 是否变化""滑动后是否返回上一屏"作为可量化证据。

与 ui_audit.py 的分工:
  ui_audit.py   —— 几何审计(C1 clipped / C2 offscreen / C3 tiny-tap), 只看能不能点;
  本脚本        —— 动态审计, 真的用手指滑一遍, 看能不能滑。

判定:
  S1 首页品牌 chip 横滑:    左滑后 scrollLeft 增大, 回滑后减小
  S2 最近查看横滑:          同上
  S3 资源库筛选条横滑:      同上
  S4 车型详情左边缘右滑:    touchstart(<=30px) -> move(+200px) -> end 后回到上一屏
  S5 横滑后 chip 仍可点选:   滑动不吞点击(滑动结束后点击 chip, 选中态变化)

用法: python3 scripts/e2e/touch_swipe_check.py [--json 输出路径]
退出码: 0 全部通过 / 1 存在失败
"""
import json
import os
import sys
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
DEMO = 'file://' + os.path.join(ROOT, 'demo.html')
DATA = os.path.join(ROOT, 'web-data', 'vehicle_sync_data.json')
TEMP = os.path.join(ROOT, 'temp')
OUT = os.path.join(TEMP, 'touch_swipe_report.json')
VIEWPORT = {'width': 390, 'height': 844}
SHOT_DIR = os.path.join(TEMP, 'touch_shots')


def chromium_path():
    base = os.path.expanduser('~/.cache/ms-playwright')
    cands = []
    if os.path.isdir(base):
        for d in sorted(os.listdir(base), reverse=True):
            for sub in ('chrome-linux64', 'chrome-linux'):
                p = os.path.join(base, d, sub, 'chrome')
                if os.path.exists(p):
                    cands.append(p)
    return cands[0] if cands else None


class Touch:
    """CDP 触摸封装: 手指按下 -> 分步移动 -> 抬起"""

    def __init__(self, cdp):
        self.cdp = cdp

    def drag(self, x0, y0, x1, y1, steps=14, hold_ms=12):
        self.cdp.send('Input.dispatchTouchEvent', {
            'type': 'touchStart',
            'touchPoints': [{'x': x0, 'y': y0, 'id': 1, 'radiusX': 12, 'radiusY': 12,
                             'force': 1}]})
        for i in range(1, steps + 1):
            x = x0 + (x1 - x0) * i / steps
            y = y0 + (y1 - y0) * i / steps
            self.cdp.send('Input.dispatchTouchEvent', {
                'type': 'touchMove',
                'touchPoints': [{'x': x, 'y': y, 'id': 1, 'radiusX': 12, 'radiusY': 12,
                                 'force': 1}]})
            time.sleep(hold_ms / 1000.0)
        self.cdp.send('Input.dispatchTouchEvent', {
            'type': 'touchEnd',
            'touchPoints': []})
        time.sleep(0.45)

    def scroll_gesture(self, x, y, dx, dy, speed=1200):
        self.cdp.send('Input.synthesizeScrollGesture', {
            'x': int(x), 'y': int(y), 'xDistance': int(dx), 'yDistance': int(dy),
            'gestureSourceType': 'touch', 'speed': speed, 'preventFling': True})
        time.sleep(0.5)


def box(page, selector):
    el = page.query_selector(selector)
    if not el:
        return None
    b = el.bounding_box()
    return b


def scroll_left(sel):
    return "() => { const e = document.querySelector(%r); return e ? e.scrollLeft : null; }" % sel


def check_container(page, touch, name, selector, results, use_cdp_only=False):
    """S1/S2/S3: 容器横滑"""
    b = box(page, selector)
    if not b:
        results.append({'id': name, 'ok': False, 'reason': '容器不存在: ' + selector})
        return
    before = page.evaluate(scroll_left(selector))
    cy = b['y'] + b['height'] / 2
    x_from = b['x'] + b['width'] * 0.8
    x_to = b['x'] + b['width'] * 0.2
    page.evaluate("(s)=>{const e=document.querySelector(s); if(e) e.scrollLeft=0;}", selector)
    before = page.evaluate(scroll_left(selector))

    mode = 'dispatchTouchEvent'
    touch.drag(x_from, cy, x_to, cy)
    mid = page.evaluate(scroll_left(selector))
    if not mid:
        # 触摸合成事件在部分 headless 构建下不进 compositor 滚动, 换成手势合成器再试一次
        mode = 'synthesizeScrollGesture'
        page.evaluate("(s)=>{const e=document.querySelector(s); if(e) e.scrollLeft=0;}", selector)
        touch.scroll_gesture(x_from, cy, -(b['width'] * 0.6), 0)
        mid = page.evaluate(scroll_left(selector))

    # 回滑
    if mode == 'synthesizeScrollGesture':
        touch.scroll_gesture(b['x'] + b['width'] * 0.2, cy, b['width'] * 0.6, 0)
    else:
        touch.drag(b['x'] + b['width'] * 0.2, cy, b['x'] + b['width'] * 0.8, cy)
    back = page.evaluate(scroll_left(selector))

    ok = bool(mid) and mid > 0 and back is not None and back < mid
    results.append({'id': name, 'ok': ok, 'mode': mode,
                    'before': before, 'after_left_swipe': mid, 'after_right_swipe': back,
                    'container_w': round(b['width'], 1),
                    'scroll_w': page.evaluate(
                        "(s)=>{const e=document.querySelector(s);return e?e.scrollWidth:0}", selector)})


def main():
    out = OUT
    if '--json' in sys.argv:
        out = sys.argv[sys.argv.index('--json') + 1]
    os.makedirs(SHOT_DIR, exist_ok=True)
    os.makedirs(TEMP, exist_ok=True)

    data = json.load(open(DATA, encoding='utf-8'))
    vehicles = data.get('vehicles') if isinstance(data, dict) else data
    target = None
    for v in vehicles:
        if '鲨鱼' in str(v.get('name', '')):
            target = v
            break
    target_id = target.get('id') if target else (vehicles[0].get('id') if vehicles else 1)
    print('[touch] 车型 %d 台, 测试对象: %s (id=%s)'
          % (len(vehicles), (target or {}).get('name', '-'), target_id))

    from playwright.sync_api import sync_playwright

    results = []
    with sync_playwright() as pg:
        browser = pg.chromium.launch(executable_path=chromium_path(), headless=True,
                                     args=['--no-sandbox', '--disable-web-security',
                                           '--allow-file-access-from-files'])
        ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=2,
                                  has_touch=True, is_mobile=True)
        page = ctx.new_page()
        page.on('dialog', lambda d: d.dismiss())
        page.goto(DEMO, wait_until='load', timeout=60000)
        page.wait_for_timeout(2200)

        page.evaluate("""async (vehicles) => {
            const u = { id: 9002, name: '触摸验证', phone: '13800000002', role: 'admin',
                        status: 'active', password: 'touch-pass-9002', created: '2026-01-01' };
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
                        appVersion: 'touch', vehicles: vehicles }, 'user_data');
                    tx.oncomplete = () => res();
                    tx.onerror = () => rej(tx.error);
                };
            });
        }""", vehicles)
        page.reload(wait_until='load', timeout=60000)
        page.wait_for_timeout(3000)

        cdp = ctx.new_cdp_session(page)
        touch = Touch(cdp)

        # ---------- S4 详情页左边缘右滑返回(放最前, 避免资源库页副作用影响会话) ----------
        page.evaluate("()=>{ try{ showScreen('screen-home'); }catch(e){} }")
        page.wait_for_timeout(600)
        page.evaluate("(id)=>{ try{ openVehicleDetail(id); }catch(e){ } }", target_id)
        page.wait_for_timeout(1600)
        screen_before = page.evaluate("()=>{ try{return state.screen}catch(e){return '?'} }")
        stack_before = page.evaluate("()=>{ try{return navHistory.slice()}catch(e){return []} }")
        page.screenshot(path=os.path.join(SHOT_DIR, 'detail_before_swipe.png'))
        touch.drag(6, VIEWPORT['height'] * 0.5, 240, VIEWPORT['height'] * 0.5 + 8)
        page.wait_for_timeout(700)
        screen_after = page.evaluate("()=>{ try{return state.screen}catch(e){return '?'} }")
        page.screenshot(path=os.path.join(SHOT_DIR, 'detail_after_swipe.png'))
        results.append({'id': 'S4_edge_back_gesture',
                        'ok': screen_before == 'screen-detail'
                              and screen_after in ('screen-vehicles', 'screen-home'),
                        'screen_before': screen_before, 'screen_after': screen_after,
                        'stack_before': stack_before,
                        'user_after': page.evaluate(
                            "()=>{ try{return (state.currentUser&&state.currentUser.name)||''}catch(e){return ''} }")})

        # ---------- S2 最近查看(先浏览 5 台车并重载, 让 recent-list 真的超一屏) ----------
        for k in range(1, 6):
            page.evaluate("(id)=>{ try{ openVehicleDetail(id); }catch(e){ } }", k)
            page.wait_for_timeout(600)
            page.evaluate("()=>{ try{ goBack(); }catch(e){} }")
            page.wait_for_timeout(400)
        page.reload(wait_until='load', timeout=60000)
        page.wait_for_timeout(3000)
        page.evaluate("()=>{ try{ showScreen('screen-home'); }catch(e){} }")
        page.wait_for_timeout(900)
        cdp = ctx.new_cdp_session(page)
        touch = Touch(cdp)
        check_container(page, touch, 'S2_recent_list', '#recent-list', results)

        # ---------- S1 首页品牌 chip ----------
        page.evaluate("()=>{ try{ showScreen('screen-home'); }catch(e){} }")
        page.wait_for_timeout(600)
        check_container(page, touch, 'S1_brand_chips', '#brand-tags', results)

        # ---------- S3 资源库筛选条 ----------
        opened = page.evaluate("""() => {
            try { if (window.MediaLibrary && typeof MediaLibrary.open === 'function') { MediaLibrary.open(); return true; } } catch(e) {}
            try { showScreen('screen-media-library'); return true; } catch(e) {}
            return false;
        }""")
        page.wait_for_timeout(2600)
        if opened:
            sel = page.evaluate("""() => {
                const rows = [...document.querySelectorAll('#screen-media-library .scroll-x')];
                let best = null, bestOver = 0, idx = -1;
                rows.forEach((r, i) => {
                    const over = r.scrollWidth - r.clientWidth;
                    if (over > bestOver) { bestOver = over; best = r; idx = i; }
                });
                if (!best) return null;
                best.setAttribute('data-swipe-target', '1');
                return '#screen-media-library .scroll-x[data-swipe-target="1"]';
            }""")
            if sel:
                check_container(page, touch, 'S3_media_filter', sel, results)
            else:
                results.append({'id': 'S3_media_filter', 'ok': False,
                                'reason': '资源库无超宽筛选条(所有横滑区均不足一屏, 无需横滑)'})
        else:
            results.append({'id': 'S3_media_filter', 'ok': False, 'reason': '资源库页未打开'})

        # ---------- S5 横滑后 chip 仍可点 ----------
        page.evaluate("()=>{ try{ showScreen('screen-home'); }catch(e){} }")
        page.wait_for_timeout(800)
        b = box(page, '#brand-tags')
        click_ok, detail = False, '未执行'
        if b:
            cy = b['y'] + b['height'] / 2
            touch.drag(b['x'] + b['width'] * 0.8, cy, b['x'] + b['width'] * 0.3, cy)
            page.wait_for_timeout(400)
            chip = page.query_selector('#brand-tags button')
            if chip:
                label = (chip.inner_text() or '').strip()
                chip.click()
                page.wait_for_timeout(700)
                active = page.evaluate("""() => {
                    const el = document.querySelector('#brand-tags button.active, #brand-tags button[class*=blue]');
                    return el ? (el.innerText || '').trim() : '';
                }""")
                click_ok = bool(active)
                detail = '滑动后点击 chip「%s」, 选中态=%s' % (label, active or '无')
            else:
                detail = '无 chip 按钮'
        results.append({'id': 'S5_chip_click_after_swipe', 'ok': click_ok, 'detail': detail})

        ctx.close()
        browser.close()

    passed = sum(1 for r in results if r.get('ok'))
    report = {'viewport': VIEWPORT, 'checked_at': time.strftime('%Y-%m-%d %H:%M:%S'),
              'device': 'Chromium headless + CDP touch (真机 adb 无设备, 见 README 说明)',
              'total': len(results), 'passed': passed, 'results': results}
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(report, f, ensure_ascii=False, indent=2)

    print('\n=== 触摸滑动验证 ===')
    for r in results:
        print(('  [PASS] ' if r.get('ok') else '  [FAIL] ') + r['id'] +
              (' | ' + json.dumps({k: v for k, v in r.items()
                                   if k not in ('id', 'ok')}, ensure_ascii=False)
               if len(r) > 2 else ' | ' + str(r.get('reason', ''))))
    print('\n[%s] 通过 %d / %d   报告: %s'
          % ('全部通过' if passed == len(results) else '存在失败', passed, len(results), out))
    sys.exit(0 if passed == len(results) else 1)


if __name__ == '__main__':
    main()
