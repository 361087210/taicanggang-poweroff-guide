#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
scripts/e2e/restore_sync_check.py — V10.31.2 需求1 恢复备份 × 下一次拉取 真实链路验证
---------------------------------------------------------------------------------------------
单元测试只能断言"源码里有 _mergeRestoreMedia 这句", 拦不住现场两个连环故障:
  F1 恢复备份后, 本机在备份之后新拍、尚未上云的照片没了（宫格直接空掉）
  F2 恢复完再来一次"从云端拉取", 数据回到恢复前 —— 恢复等于白做

本脚本在真实 Chromium + 真实 IndexedDB 里跑完整链路:
  写入本地车型(1张本地新图) → 导入备份(1张备份图 + 1台新车型)
  → 断言两台车的媒体合并结果与板块/标签对齐
  → 断言本机未上云意图台账被登记(add/edit)
  → mock 云端数据(只含备份图) 后真调 doSyncDownload()
  → 断言本地新图仍在、意图仍在(下一轮回传不会被吞)

用法: python3 scripts/e2e/restore_sync_check.py
退出码: 0 全通过 / 1 有失败项
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from thumb_coverage_check import chromium_path, ROOT, DEMO, VIEWPORT  # noqa: E402

PASS = []
FAIL = []


def check(name, ok, detail=''):
    (PASS if ok else FAIL).append(name)
    print('  [%s] %s%s' % ('PASS' if ok else 'FAIL', name, (' -> ' + str(detail)) if detail else ''))


BACKUP_JS = r"""
async (backup) => {
  /* handleImportBackup(inputEl, presetData): 传 null 走"云端备份恢复"分支。
     二次确认用的是应用内 showConfirm 弹窗(不是浏览器原生 confirm),
     必须等 confirmCallback 就位后调 confirmAction() 点"确定"。 */
  if (typeof handleImportBackup !== 'function') return { err: 'handleImportBackup 缺失' };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let err = '';
  const task = handleImportBackup(null, backup).catch(e => { err = String(e && e.message || e); });
  for (let i = 0; i < 50 && typeof confirmCallback !== 'function'; i++) await sleep(100);
  if (typeof confirmCallback !== 'function') return { err: err || '二次确认弹窗未出现' };
  try { confirmAction(); } catch (e) {}
  await Promise.race([task, sleep(8000)]);
  await sleep(700);
  return err ? { err } : { ok: true };
}
"""


def main():
    from playwright.sync_api import sync_playwright

    exe = chromium_path()
    print('[restore] 使用浏览器: %s' % (exe or '(默认)'))

    with sync_playwright() as pg:
        browser = pg.chromium.launch(executable_path=exe, headless=True,
                                     args=['--no-sandbox', '--disable-web-security',
                                           '--allow-file-access-from-files'])
        ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=1)
        page = ctx.new_page()
        page.on('dialog', lambda d: d.accept())
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))

        # ---------- 1. 造本地数据: 1台车, 只有1张"本地新拍未上云"的图 ----------
        page.goto(DEMO, wait_until='load', timeout=60000)
        page.wait_for_timeout(2000)
        page.evaluate("""async () => {
            const u = { id: 9101, name: '恢复链路审计', phone: '13900000001', role: 'admin',
                        status: 'active', password: 'audit-pass-9101', created: '2026-01-01' };
            localStorage.setItem('tcg_users', JSON.stringify([u]));
            const ts = Date.now();
            let sig = '';
            try { sig = await signSession(u.id, u.phone, ts, u.password); } catch (e) {}
            localStorage.setItem('tcg_session', JSON.stringify({ uid: u.id, phone: u.phone, ts, sig }));
            const vs = [{
                id: 8801, display: '恢复测试车A', brand: '测试', model: 'A',
                photoPaths: ['local_new_8801.jpg'],
                photoSections: ['exterior'], photoLabels: ['本机新拍'],
                videoPaths: [], photos: 1, videos: 0,
                remark: '本机备注', pinyin: ''
            }];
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
                        appVersion: 'audit', vehicles: vs }, 'user_data');
                    tx.oncomplete = () => res();
                    tx.onerror = () => rej(tx.error);
                };
            });
        }""")
        page.reload(wait_until='load', timeout=60000)
        page.wait_for_timeout(2600)

        before = page.evaluate("() => (typeof VEHICLES!=='undefined') ? VEHICLES.map(v=>({id:v.id,n:(v.photoPaths||[]).length})) : []")
        check('0. 前置: 本地已有车型 8801（1 张本地新图）',
              any(x['id'] == 8801 for x in before), str(before))

        # ---------- 2. 导入备份: 8801 换一张备份图 + 新增 8802 ----------
        backup = {
            'type': 'vehicle_poweroff_backup',
            'version': 'v10.31.2',
            'timestamp': '2026-12-15T10:00:00.000Z',
            'vehicleCount': 2,
            'vehicles': [
                {'id': 8801, 'display': '恢复测试车A', 'brand': '测试', 'model': 'A',
                 'photoPaths': ['bk_old_8801.jpg'],
                 'photoSections': ['exterior'], 'photoLabels': ['备份旧图'],
                 'videoPaths': [], 'photos': 1, 'videos': 0, 'remark': '备份备注', 'pinyin': ''},
                {'id': 8802, 'display': '恢复测试车B', 'brand': '测试', 'model': 'B',
                 'photoPaths': ['bk_only_8802.jpg', 'bk_only_8802b.jpg'],
                 'photoSections': ['exterior', 'interior'], 'photoLabels': ['备份图1', '备份图2'],
                 'videoPaths': [], 'photos': 2, 'videos': 0, 'pinyin': ''}
            ],
            'media': {'registry': [], 'trash': [], 'deleteQueue': []}
        }
        print('\n--- 需求1 恢复备份 ---')
        res = page.evaluate(BACKUP_JS, backup)
        check('1. 恢复备份调用未报错', res.get('ok') is True, str(res))

        after = page.evaluate("""() => {
            const a = (typeof VEHICLES!=='undefined') ? VEHICLES.find(v=>v.id===8801) : null;
            const b = (typeof VEHICLES!=='undefined') ? VEHICLES.find(v=>v.id===8802) : null;
            return {
                aPaths: a ? (a.photoPaths||[]) : null,
                aSecs: a ? (a.photoSections||[]) : null,
                aLabs: a ? (a.photoLabels||[]) : null,
                aPhotos: a ? a.photos : null,
                aRemark: a ? a.remark : null,
                bPaths: b ? (b.photoPaths||[]) : null,
                bSecs: b ? (b.photoSections||[]) : null,
                total: (typeof VEHICLES!=='undefined') ? VEHICLES.length : 0
            };
        }""")
        a_paths = after.get('aPaths') or []
        _has_local = any('local_new_8801.jpg' in (x or '') for x in a_paths)
        check('2. 本机旧图没被备份覆盖掉（本地+备份并存）',
              _has_local and any('bk_old_8801.jpg' in (x or '') for x in a_paths),
              str(a_paths))
        check('3. photoSections/photoLabels 与 photoPaths 等长对齐',
              len(after.get('aSecs') or []) == len(a_paths) and len(after.get('aLabs') or []) == len(a_paths),
              'secs=%s labs=%s' % (after.get('aSecs'), after.get('aLabs')))
        check('4. photos 计数随合并重算（不再是备份里的 1）',
              after.get('aPhotos') == len(a_paths),
              'photos=%s len=%s' % (after.get('aPhotos'), len(a_paths)))
        check('5. 备份里的新车型 8802 已加入且 2 张图完整',
              len(after.get('bPaths') or []) == 2 and len(after.get('bSecs') or []) == 2,
              'paths=%s secs=%s' % (after.get('bPaths'), after.get('bSecs')))

        dirty = page.evaluate("() => { try { return localDirtyMap(); } catch(e) { return {__err:String(e)}; } }")
        check('6. 恢复后登记本机未上云意图（8801=edit / 8802=add）',
              str((dirty or {}).get('8801', {}).get('t')) == 'edit'
              and str((dirty or {}).get('8802', {}).get('t')) == 'add',
              str(dirty))

        # ---------- 3. 模拟"下一次拉取": 云端只有备份图, 没有本地新图 ----------
        print('\n--- 需求1 恢复后被下一次拉取覆盖 ---')
        pull = page.evaluate("""async () => {
            /* 打桩云端返回 + 绕过飞书配置门禁, 真调 doSyncDownload 的合并/镜像逻辑 */
            window.getFeishuCfg = () => ({ appId: 'audit', appSecret: 'audit', folder: 'audit' });
            window.feishuCfgReady = () => true;
            window.downloadSyncDataMigrated = async () => ({
                timestamp: new Date().toISOString(),
                vehicles: [
                    { id: 8801, display: '恢复测试车A', brand: '测试', model: 'A',
                      photoPaths: ['bk_old_8801.jpg'], photoSections: ['exterior'],
                      photoLabels: ['备份旧图'], videoPaths: [], photos: 1, videos: 0,
                      remark: '备份备注', pinyin: '' },
                    { id: 8802, display: '恢复测试车B', brand: '测试', model: 'B',
                      photoPaths: ['bk_only_8802.jpg', 'bk_only_8802b.jpg'],
                      photoSections: ['exterior', 'interior'],
                      photoLabels: ['备份图1', '备份图2'], videoPaths: [], photos: 2, videos: 0, pinyin: '' }
                ]
            });
            try { await doSyncDownload(); } catch (e) { return { err: String(e && e.message || e) }; }
            await new Promise(r => setTimeout(r, 800));
            const a = VEHICLES.find(v => v.id === 8801);
            const b = VEHICLES.find(v => v.id === 8802);
            return {
                aPaths: a ? (a.photoPaths || []) : null,
                bPaths: b ? (b.photoPaths || []) : null,
                dirty: (typeof localDirtyMap === 'function') ? localDirtyMap() : null,
                total: VEHICLES.length
            };
        }""")
        check('7. 拉取流程本身未抛错', 'err' not in pull, str(pull.get('err')))
        a2 = pull.get('aPaths') or []
        check('8. 拉取后本地新图仍在（未被云端旧副本吃掉）',
              any('local_new_8801.jpg' in (x or '') for x in a2), str(a2))
        check('9. 拉取后本机未上云意图仍在（下一轮仍会回传）',
              str((pull.get('dirty') or {}).get('8801', {}).get('t')) == 'edit',
              str(pull.get('dirty')))
        check('10. 拉取后车型数量一致（8801/8802 都在）',
              pull.get('total') == 2, 'total=%s' % pull.get('total'))

        # ---------- 4. 恢复后必须真的能回传云端（不能只活在本地） ----------
        print('\n--- 需求1 恢复后回传 ---')
        up = page.evaluate("""async () => {
            const sleep = ms => new Promise(r => setTimeout(r, ms));
            let captured = null;
            /* 打桩上传管线: 只抓 payload, 不真发网络 */
            window._syncUploadPipeline = async function () {
                captured = VEHICLES.map(v => ({
                    id: v.id, paths: (v.photoPaths || []).slice()
                }));
                return { ok: true, vehicles: VEHICLES.length,
                         photos: VEHICLES.reduce((n, v) => n + (v.photoPaths || []).length, 0) };
            };
            try { await _runAutoSyncAfterSave(); } catch (e) { return { err: String(e && e.message || e) }; }
            await sleep(400);
            return { captured: captured, dirty: (typeof localDirtyMap === 'function') ? localDirtyMap() : null };
        }""")
        cap = up.get('captured') or []
        ca = next((x for x in cap if x.get('id') == 8801), None)
        check('12. 恢复后自动同步真的跑起来并带上合并后的媒体',
              ca is not None and len(ca.get('paths') or []) >= 2, str(cap)[:300])
        check('13. 上云成功后未上云意图台账被清空',
              not up.get('dirty'), str(up.get('dirty')))

        page_err = [e for e in errors if 'ResizeObserver' not in e]
        check('11. 全链路无未捕获页面异常', len(page_err) == 0, str(page_err[:2]))

        browser.close()

    print('\n' + '=' * 62)
    print('恢复备份/拉取链路 E2E: 通过 %d / 失败 %d / 总计 %d'
          % (len(PASS), len(FAIL), len(PASS) + len(FAIL)))
    print('=' * 62)
    if FAIL:
        for f in FAIL:
            print('  - ' + f)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
