#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""探测 COS 默认域名对不同后缀对象的公网下载策略。

背景
----
腾讯云 COS 对「APK/IPA」类文件走默认域名下载会直接返回
    403 DownloadForbidden
    "The APK/IPA file is not allowed to be distributed in a public network
     using COS default domain, please use custom domain instead."
也就是说: 安装包上传成功 ≠ 用户能下。要给国内用户一条可用直链, 必须先确认
哪个后缀在默认域名下允许公开下载, 再决定直链命名(例如 .apk.bin / .zip / .apk)。

本脚本做的事
------------
对若干候选后缀各上传一个 200 字节探针对象, 立刻匿名 GET 一次, 打印
HTTP 状态与 COS 错误码, 最后把所有探针对象删掉。只读结论, 不碰正式安装包。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from cos_release_sync import _cos_raw, public_url  # noqa: E402
from process_media_delete_queue import _cos_send, log  # noqa: E402

PROBE_DIR = '_probe'
CANDIDATES = [
    ('apk', 'application/vnd.android.package-archive'),
    ('apk.bin', 'application/octet-stream'),
    ('zip', 'application/zip'),
    ('apk.zip', 'application/zip'),
    ('ipa.bin', 'application/octet-stream'),
]
BODY = b'probe-' * 33  # 198 字节


def main():
    import urllib.request

    rows = []
    for suffix, ctype in CANDIDATES:
        key = '%s/probe-%s.%s' % (PROBE_DIR, 'release', suffix)
        st, _hd, body = _cos_send('PUT', key, BODY, {'Content-Type': ctype},
                                  timeout=60, retries=2)
        if st not in (200, 204):
            rows.append((suffix, 'upload:%s' % st, (body or '')[:120]))
            continue
        try:
            with urllib.request.urlopen(public_url(key), timeout=40) as r:
                code = r.status
                err = ''
        except Exception as e:
            code = getattr(e, 'code', 0)
            err = ''
            try:
                err = e.read().decode('utf-8', 'replace')
            except Exception:
                pass
            import re
            m = re.search(r'<Code>([^<]+)</Code>', err or '')
            err = m.group(1) if m else str(e)[:80]
        rows.append((suffix, 'get:%s' % code, err))
        _cos_send('DELETE', key, timeout=60)

    log('=== COS 默认域名后缀探测(匿名 GET) ===')
    for suffix, code, note in rows:
        log('  .%-8s %-12s %s' % (suffix, code, note))
    ok = [r[0] for r in rows if r[1] == 'get:200']
    log('可公开下载的后缀: %s' % (', '.join(ok) if ok else '(无)'))
    return 0


if __name__ == '__main__':
    sys.exit(main())
