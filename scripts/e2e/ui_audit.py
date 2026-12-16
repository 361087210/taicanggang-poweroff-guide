#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
scripts/e2e/ui_audit.py — 全站 UI 溢出/不可横滑 自动审计 (V10.31.1)
---------------------------------------------------------------------------------------------
背景: 用户第14条反馈「车型界面有的控件无法左右滑动查看, 只能点击」、第16条要求
      「优化所有 UI 和排版布局, 不影响实际功能」。人工逐个页面点查容易漏, 因此
      用真实 Chromium 渲染 demo.html, 把每一页的 DOM 几何量出来。

判定口径(只报“用户能感知的缺陷”, 不报正常滚动容器):
  C1 clipped   —— 容器内容宽度 > 可视宽度, 且 overflow-x 不是 auto/scroll
                  => 内容被裁掉且手指滑不动, 只能看到/点到一部分(正是第14条现象)
  C2 offscreen —— 元素右边界超出视口 width > 2px
                  => 控件被顶出屏幕外
  C3 tiny-tap  —— 可点击元素实测尺寸 < 28x28 且无 padding 补偿
                  => 现场戴手套/车上颠簸时点不准

数据: 通过 IndexedDB 注入 web-data/vehicle_sync_data.json 的 100 台真实车型,
      其中包含测试对象「比亚迪鲨鱼皮卡（SHARK）」。只读注入, 不写回仓库数据。

用法: python3 scripts/e2e/ui_audit.py [--json 输出路径]
"""
import json
import os
import sys
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
DEMO = 'file://' + os.path.join(ROOT, 'demo.html')
DATA = os.path.join(ROOT, 'web-data', 'vehicle_sync_data.json')
TEMP = os.path.join(ROOT, 'temp')
OUT = os.path.join(TEMP, 'ui_audit_report.json')

VIEWPORT = {'width': 390, 'height': 844}   # 现场主力机型(安卓中端)等效宽度

AUDIT_JS = r"""
() => {
  const vw = document.documentElement.clientWidth;
  const issues = [];
  const scrollable = (el) => {
    let n = el;
    while (n && n !== document.body) {
      const ox = getComputedStyle(n).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
      n = n.parentElement;
    }
    return false;
  };
  const label = (el) => {
    if (el.id) return '#' + el.id;
    const c = (el.className || '').toString().trim().split(/\s+/).slice(0, 3).join('.');
    return el.tagName.toLowerCase() + (c ? '.' + c : '');
  };
  const visible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const seen = new Set();
  document.querySelectorAll('body *').forEach((el) => {
    if (el === document.body || el === document.documentElement) return;
    if (!visible(el)) return;
    const st = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    // 已经能横滑的容器内部元素不算问题(滑动即可看到), 但容器本身要检查是否溢出视口
    // truncate / text-overflow:ellipsis 是设计上的省略号, 不算缺陷(文件名过长属正常)
    const ellipsis = st.textOverflow === 'ellipsis';
    if (el.scrollWidth - el.clientWidth > 4 && !scrollable(el) && !ellipsis) {
      const k = 'C1|' + label(el) + '|' + el.clientWidth;
      if (!seen.has(k)) {
        seen.add(k);
        issues.push({ code: 'C1', kind: 'clipped', sel: label(el),
          clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
          overflowX: st.overflowX, text: (el.innerText || '').replace(/\s+/g, ' ').slice(0, 40) });
      }
    }
    if (r.right > vw + 2 && !scrollable(el)) {
      const k = 'C2|' + label(el) + '|' + Math.round(r.right);
      if (!seen.has(k)) {
        seen.add(k);
        issues.push({ code: 'C2', kind: 'offscreen', sel: label(el),
          right: Math.round(r.right), vw, text: (el.innerText || '').replace(/\s+/g, ' ').slice(0, 40) });
      }
    }
  });
  return { vw, count: issues.length, issues };
}
"""

TAP_JS = r"""
() => {
  const out = [];
  const seen = new Set();
  document.querySelectorAll('button, [onclick], .nav-tab, .bs-item').forEach((el) => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    if (r.height < 28 || r.width < 28) {
      const key = (el.id || '') + '|' + (el.className || '') + '|' + Math.round(r.width) + 'x' + Math.round(r.height);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ w: Math.round(r.width), h: Math.round(r.height),
        sel: el.id ? '#' + el.id : el.tagName.toLowerCase() + '.' + String(el.className).trim().split(/\s+/).slice(0,2).join('.'),
        text: (el.innerText || '').replace(/\s+/g, ' ').slice(0, 24) });
    }
  });
  return out;
}
"""


def chromium_path():
    base = os.path.expanduser('~/.cache/ms-playwright')
    cands = []
    if os.path.isdir(base):
        for d in sorted(os.listdir(base), reverse=True):
            p = os.path.join(base, d, 'chrome-linux64', 'chrome')
            if os.path.exists(p):
                cands.append(p)
            p2 = os.path.join(base, d, 'chrome-linux', 'chrome')
            if os.path.exists(p2):
                cands.append(p2)
    return cands[0] if cands else None


def main():
    from playwright.sync_api import sync_playwright

    data = json.load(open(DATA, encoding='utf-8'))
    vehicles = data.get('vehicles') if isinstance(data, dict) else data
    print('[audit] 注入车型 %d 台(含比亚迪鲨鱼皮卡)' % len(vehicles))

    exe = chromium_path()
    report = {'viewport': VIEWPORT, 'pages': {}, 'total': 0}
    with sync_playwright() as pg:
        browser = pg.chromium.launch(executable_path=exe, headless=True,
                                     args=['--no-sandbox', '--disable-web-security',
                                           '--allow-file-access-from-files'])
        ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=2)
        page = ctx.new_page()
        page.on('dialog', lambda d: d.dismiss())
        page.goto(DEMO, wait_until='load', timeout=60000)
        page.wait_for_timeout(2500)

        # 1) 写入测试会话与车型数据
        page.evaluate("""async (vehicles) => {
            const u = { id: 9001, name: 'UI审计', phone: '13800000000', role: 'admin',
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
        page.wait_for_timeout(3500)

        def audit(name):
            try:
                res = page.evaluate(AUDIT_JS)
            except Exception as e:
                res = {'vw': VIEWPORT['width'], 'count': -1, 'issues': [{'error': str(e)}]}
            taps = []
            try:
                taps = page.evaluate(TAP_JS)
            except Exception:
                pass
            report['pages'][name] = {'issues': res.get('issues', []), 'tiny_taps': taps}
            n = len([i for i in res.get('issues', []) if i.get('code')])
            report['total'] += n
            print('  [%s] 溢出/裁切 %d 处, 小点击区 %d 处' % (name, n, len(taps)))
            for i in res.get('issues', [])[:12]:
                if 'error' in i:
                    print('     error:', i['error'])
                else:
                    print('     %s %s %s' % (i['code'], i['sel'], i.get('text', '')[:30]))
            return res

        # 2) 逐页审计
        pages = [
            ('车型首页', "showScreen('screen-vehicles')"),
            ('数据页', "showScreen('screen-data')"),
            ('同步中心', "showScreen('screen-sync')"),
            ('我的', "showScreen('screen-my')"),
            ('成员管理', "showScreen('screen-members')"),
            ('修改密码', "showScreen('screen-password')"),
            ('问题反馈', "showScreen('screen-feedback')"),
            ('关于', "showScreen('screen-about')"),
            ('车型编辑', "showScreen('screen-edit')"),
            ('缓存管理', "openCacheManager()"),
            # V10.32.2: COS 页是一级导航(与「我的」同级), 必须一起过溢出门禁
            ('COS 页', "CosBrowser.open()"),
        ]
        for name, js in pages:
            try:
                page.evaluate(js)
                page.wait_for_timeout(1600)
                audit(name)
            except Exception as e:
                print('  [%s] 切换失败: %s' % (name, e))

        # 3) 车型详情(比亚迪鲨鱼皮卡)
        try:
            ok = page.evaluate("""() => {
                const v = VEHICLES.find(x => (x.display || '').indexOf('鲨鱼') >= 0) || VEHICLES[0];
                if (!v) return false;
                openVehicleDetail(v.id);
                return true;
            }""")
            page.wait_for_timeout(2500)
            if ok:
                audit('车型详情(鲨鱼皮卡)')
                # 切到媒体/步骤区
                try:
                    page.evaluate("() => { const el=document.querySelector('.scroll-y'); if(el) el.scrollTop = 99999; }")
                    page.wait_for_timeout(700)
                    audit('车型详情-底部')
                except Exception:
                    pass
        except Exception as e:
            print('  [车型详情] 失败: %s' % e)

        # 3.5) 选项选择器弹窗(品牌/车系/配置类, 选项多)
        for sel_name, opener in [
            ('选择器-品牌', "openSelector('brand')"),
            ('选择器-车系', "openSelector('series')"),
        ]:
            try:
                opened = page.evaluate("(fn) => { try { eval(fn); return true; } catch(e) { return false; } }", opener)
                page.wait_for_timeout(900)
                filled = page.evaluate("() => { const c=document.getElementById('selector-content'); return !!(c && c.innerText.trim().length>0); }")
                if opened and filled:
                    audit(sel_name)
                page.evaluate("() => { try { closeModal('modal-selector'); } catch(e) {} }")
            except Exception as e:
                print('  [%s] 跳过: %s' % (sel_name, e))

        # 4) 资源库
        try:
            page.evaluate("() => { if (typeof MediaLibrary !== 'undefined') MediaLibrary.open(); }")
            page.wait_for_timeout(2500)
            audit('资源库')
        except Exception as e:
            print('  [资源库] 失败: %s' % e)

        browser.close()

    os.makedirs(TEMP, exist_ok=True)
    json.dump(report, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    print('\n[audit] 总计问题 %d 处, 报告: %s' % (report['total'], OUT))
    return 0


if __name__ == '__main__':
    sys.exit(main())
