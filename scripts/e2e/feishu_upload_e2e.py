#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""飞书上传端上链路 E2E：直接驱动 demo.html 里的 httpUploadFileSmart
验证 1MB(单次) / 6MB(分片) / 22MB(强制分片) 三条真实路径 + 错误码语义。
不打印任何密钥。测试文件用完即删。
"""
import json, os, re, sys, time, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
KEYFILE = '/home/123z/Desktop/秘钥.txt'
FOLDER = 'CeT0fYNgalU4fQdW9etcJLJGn1b'
BASE = 'https://open.feishu.cn/open-apis'

def creds():
    raw = open(KEYFILE, encoding='utf-8', errors='ignore').read()
    aid = re.search(r'飞书\s*App\s*ID[^\w]*([A-Za-z0-9_\-]+)', raw)
    sec = re.search(r'飞书\s*App\s*Secret[^\w]*([A-Za-z0-9]+)', raw)
    return (aid.group(1) if aid else None), (sec.group(1) if sec else None)

app_id, app_secret = creds()
assert app_id and app_secret

def token():
    body = json.dumps({'app_id': app_id, 'app_secret': app_secret}).encode()
    r = urllib.request.Request(BASE + '/auth/v3/tenant_access_token/internal', data=body,
                               headers={'Content-Type': 'application/json'}, method='POST')
    with urllib.request.urlopen(r, timeout=30) as resp:
        return json.loads(resp.read())['tenant_access_token']

def delete_file(tok, ft):
    r = urllib.request.Request(BASE + '/drive/v1/files/%s?type=file' % ft,
                               headers={'Authorization': 'Bearer ' + tok}, method='DELETE')
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code

def main():
    from playwright.sync_api import sync_playwright
    tok = token()
    results = []
    def check(name, ok, detail=''):
        results.append(ok)
        print('  [%s] %s%s' % ('PASS' if ok else 'FAIL', name, (' — ' + str(detail)) if detail else ''), flush=True)

    created = []
    with sync_playwright() as p:
        exe = None
        cache = os.path.expanduser('~/.cache/ms-playwright')
        if os.path.isdir(cache):
            for cand in os.listdir(cache):
                if cand.startswith('chromium-') and 'headless_shell' not in cand:
                    cand_p = os.path.join(cache, cand, 'chrome-linux64', 'chrome')
                    if os.path.exists(cand_p):
                        exe = cand_p
        b = p.chromium.launch(executable_path=exe,
                              args=['--no-sandbox', '--allow-file-access-from-files',
                                    '--disable-web-security'])
        pg = b.new_page()
        # 构建期注入等价：仅驻留浏览器内存，不落盘；用于让分片路径拿到 appId/appSecret
        pg.add_init_script("window.__BUILD_SECRETS__=%s;" % json.dumps(
            {'appId': app_id, 'appSecret': app_secret}, ensure_ascii=False))
        errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.goto('file://' + os.path.join(ROOT, 'demo.html'), wait_until='load')
        pg.wait_for_timeout(3000)

        has = pg.evaluate("typeof httpUploadFileSmart === 'function' && typeof feishuErrText === 'function'")
        check('E0 demo.html 暴露 httpUploadFileSmart/feishuErrText', has, 'pageerrors=%d' % len(errs))

        # E1: 1MB 单次 upload_all
        r1 = pg.evaluate("""async ({token, folder, size}) => {
            const u8 = new Uint8Array(size);
            for (let i=0;i<size;i++) u8[i] = (i*31+7)&0xff;
            const blob = new Blob([u8], {type:'image/jpeg'});
            const res = await httpUploadFileSmart({token, folderToken:folder,
                fileName:'tcg_js_e2e_small_'+Date.now()+'.jpg', blob});
            return {code:res&&res.code, msg:res&&res.msg, ft:(res&&res.data&&res.data.file_token)||null};
        }""", {'token': tok, 'folder': FOLDER, 'size': 1024*1024})
        check('E1 1MB 走 upload_all 成功', r1['code'] == 0 and r1['ft'], r1)
        if r1.get('ft'): created.append(r1['ft'])

        # E2: 6MB 分片（4MB/片，验 checksum + finish）
        r2 = pg.evaluate("""async ({token, folder, size}) => {
            const u8 = new Uint8Array(size);
            for (let i=0;i<size;i++) u8[i] = (i*17+3)&0xff;
            const blob = new Blob([u8], {type:'video/mp4'});
            const res = await httpUploadFileSmart({token, folderToken:folder,
                fileName:'tcg_js_e2e_6m_'+Date.now()+'.mp4', blob});
            return {code:res&&res.code, msg:res&&res.msg, ft:(res&&res.data&&res.data.file_token)||null};
        }""", {'token': tok, 'folder': FOLDER, 'size': 6*1024*1024})
        check('E2 6MB 走分片成功', r2['code'] == 0 and r2['ft'], r2)
        if r2.get('ft'): created.append(r2['ft'])

        # E3: 22MB 必须被"飞书 20MB 真实上限"前置拦截（不再白传一遍再 1061043）
        r3 = pg.evaluate("""async ({token, folder, size}) => {
            const u8 = new Uint8Array(size);
            for (let i=0;i<size;i++) u8[i] = (i*13+11)&0xff;
            const blob = new Blob([u8], {type:'video/mp4'});
            const res = await httpUploadFileSmart({token, folderToken:folder,
                fileName:'tcg_js_e2e_22m_'+Date.now()+'.mp4', blob});
            return {code:res&&res.code, msg:res&&res.msg, tooLarge:!!(res&&res.__tooLarge),
                    hint:res&&res.__hint, maxBytes:res&&res.__maxBytes, ft:(res&&res.data&&res.data.file_token)||null};
        }""", {'token': tok, 'folder': FOLDER, 'size': 22*1024*1024})
        check('E3 22MB 被 20MB 真实上限前置拦截(1061043 + 明确提示)',
              r3['code'] == 1061043 and r3['tooLarge'] is True and bool(r3['hint']) and not r3['ft'],
              r3)
        if r3.get('ft'): created.append(r3['ft'])

        # E4: 错误码语义（官方口径）
        texts = pg.evaluate("""() => ({
            forbidden: feishuErrText({code:1061004, msg:'forbidden'}),
            deleted:   feishuErrText({code:1061041, msg:'parent node has been deleted'}),
            retry:     feishuErrText({code:1061045, msg:'can retry'}),
            toobig:    feishuErrText({code:1061043, msg:'file size beyond limit'}),
            retryable: [feishuErrRetryable({code:1061001}), feishuErrRetryable({code:1061045}),
                        feishuErrRetryable({code:1061004})]
        })""")
        check('E4.1 1061004 提示"无权限"而非容量/超限',
              '无权限' in texts['forbidden'] and '容量' not in texts['forbidden'], texts['forbidden'][:60])
        check('E4.2 1061041 提示"上传点已被删除"', '删除' in texts['deleted'], texts['deleted'][:60])
        check('E4.3 1061045 提示可重试且不误报频控',
              '重试' in texts['retry'] and '频控' not in texts['retry'], texts['retry'][:60])
        check('E4.4 1061043 提示 20MB 上限并指向 COS', ('20MB' in texts['toobig']) and ('COS' in texts['toobig']), texts['toobig'][:60])
        check('E4.5 可重试判定: 1061001/1061045=true, 1061004=false',
              texts['retryable'] == [True, True, False], texts['retryable'])

        # E5: 目标目录不存在 → 应给出 1061044 而非静默失败
        r5 = pg.evaluate("""async ({token, size}) => {
            const u8 = new Uint8Array(size);
            const blob = new Blob([u8], {type:'image/jpeg'});
            const res = await httpUploadFileSmart({token, folderToken:'fldcnINVALID_TOKEN_FOR_TEST',
                fileName:'tcg_js_e2e_badfolder_'+Date.now()+'.jpg', blob});
            return {code:res&&res.code, msg:res&&res.msg, text:feishuErrText(res)};
        }""", {'token': tok, 'size': 1024})
        check('E5 无效目录返回明确错误码+中文提示',
              r5['code'] not in (0, None) and bool(r5['text']), '%s | %s' % (r5['code'], (r5['text'] or '')[:80]))

        check('E6 全程无页面 JS 崩溃', len(errs) == 0, '; '.join(errs[:2]))
        b.close()

    for ft in created:
        delete_file(tok, ft)
    ok = sum(1 for x in results if x)
    print('\n飞书端上链路 E2E: %d passed, %d failed' % (ok, len(results) - ok))
    return 0 if ok == len(results) else 1

if __name__ == '__main__':
    sys.exit(main())
