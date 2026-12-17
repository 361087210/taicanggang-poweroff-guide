#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把安装包(APK/IPA/校验文件)同步到 COS, 并回写 version.json 的国内直链路径。

为什么需要这个脚本
------------------
V10.33.6 现场问题: GitHub Release 在国内网络经常连不上/极慢, 用户点「下载安装包」
要么 404 超时, 要么几十 KB/s 下到一半失败; 而 COS(腾讯云上海) 国内速度稳定。
此脚本把「以前发过的」和「以后新发的」安装包都放到同一个稳定位置:

    releases/<tag>/tcg_poweroff_v<ver>.apk
    releases/<tag>/tcg_poweroff_v<ver>.apk.sha256
    releases/<tag>/tcg_poweroff_v<ver>_ios.ipa
    releases/version.json                ← version.json 镜像(国内更新检测源)

设计要点
--------
1. 幂等: 已存在且大小一致的对象直接跳过(--force 可强传), 定时任务反复跑不会重复上传。
2. 可复核: 上传后 HEAD 一次, 大小不符直接报错退出, 不写 version.json 的假地址。
3. 回写 version.json 只新增/更新 cos* 字段, 不碰 downloadUrl(GitHub 作为海外/兜底源)。

用法
----
    # 当前 tag 构建产物(tag 触发时由 workflow 调用)
    python3 scripts/cos_release_sync.py --tag v10.33.6 \
        --apk release/tcg_poweroff_v10.33.6.apk \
        --sha256 release/tcg_poweroff_v10.33.6.apk.sha256 \
        --ipa release/tcg_poweroff_v10.33.6_ios.ipa

    # 历史安装包全量补齐(定时/手动)
    python3 scripts/cos_release_sync.py --sync-history --limit 30

    # 只刷新 COS 上的 version.json 镜像(App 国内更新检测源)
    python3 scripts/cos_release_sync.py --publish-version
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
import time
import urllib.error
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from process_media_delete_queue import (  # noqa: E402
    COS_HOST, _cos_send, cos_head, cos_signature, env, log)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERSION_FILE = os.path.join(ROOT, 'version.json')
OWNER = '361087210'
REPO = 'taicanggang-poweroff-guide'
PREFIX = 'releases'

CONTENT_TYPES = {
    '.apk': 'application/vnd.android.package-archive',
    '.ipa': 'application/octet-stream',
    '.sha256': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
}


def public_url(key):
    return 'https://%s/%s' % (COS_HOST, urllib.parse.quote(key, safe='/'))


def _ctype(name):
    for ext, ct in CONTENT_TYPES.items():
        if name.lower().endswith(ext):
            return ct
    return 'application/octet-stream'


def _head_size(key):
    """返回对象大小(字节), 不存在返回 None。HEAD 响应体为空, 用 Content-Length 头。"""
    import urllib.request

    secret_id = env('TCG_COS_SECRET_ID')
    secret_key = env('TCG_COS_SECRET_KEY')
    if not secret_id or not secret_key:
        raise RuntimeError('缺少 COS 密钥(TCG_COS_SECRET_ID / TCG_COS_SECRET_KEY)')
    from process_media_delete_queue import cos_signature

    encoded = '/' + urllib.parse.quote(key, safe='/~')
    req = urllib.request.Request('https://%s%s' % (COS_HOST, encoded), method='HEAD', headers={
        'Host': COS_HOST,
        'Authorization': cos_signature(secret_id, secret_key, 'HEAD', key, COS_HOST,
                                       uri='/' + key if key != urllib.parse.unquote(encoded[1:]) else encoded),
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return int(r.headers.get('Content-Length') or 0)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise RuntimeError('COS HEAD %s -> HTTP %s' % (key, e.code))



PART_SIZE = 1024 * 1024  # COS 分块最小 1MB(最后一块除外)


def _xml_tag(text, tag):
    m = re.search(r'<%s>([^<]+)</%s>' % (tag, tag), text or '')
    return m.group(1) if m else None


def _cos_raw(method, key, query=None, body=None, headers=None, timeout=120):
    """直接发一个 COS 请求并拿到响应头(分块上传需要 ETag), 失败不抛异常。"""
    import urllib.request

    sid = env('TCG_COS_SECRET_ID')
    skey = env('TCG_COS_SECRET_KEY')
    enc = '/' + urllib.parse.quote(key, safe='/~')
    qs = ''
    if query:
        qs = '?' + '&'.join('%s=%s' % (k, urllib.parse.quote(str(v), safe='-_.~'))
                            for k, v in sorted(query.items(), key=lambda kv: str(kv[0]).lower()))
    url = 'https://%s%s%s' % (COS_HOST, enc, qs)
    h = {'Host': COS_HOST,
         'Authorization': cos_signature(sid, skey, method, key, COS_HOST, uri=enc, query=query)}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, dict(r.headers), r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers or {}), e.read().decode('utf-8', 'replace')


def _multipart_put(local, key, ctype, cache_control, size, extra_headers=None):
    """分块上传(initiate -> upload_part xN -> complete), 每块 1MB 独立请求。

    为什么不用单次 PUT / 官方 SDK:
      - 单次 PUT: GitHub Actions(美区) 到 COS 上海跨境链路上, 十几 MB 一次 write
        会被中间设备掐断(Broken pipe / HTTP2 framing), 实测必失败;
      - 官方 SDK upload_file: 在本链路出现过无响应的长时间挂起(20 分钟不结束);
      - 结论: 1MB 小块 + 每块独立连接 + 有限重试, 是这个环境下唯一可控的方式。
    """
    init_headers = {'Content-Type': 'application/xml'}
    if extra_headers:
        init_headers.update({k: v for k, v in extra_headers.items()
                             if k.lower() not in ('content-type', 'content-length')})
    st, hd, body = _cos_raw('POST', key, query={'uploads': ''}, body=b'',
                            headers=init_headers, timeout=60)
    if st != 200:
        return None, 'initiate HTTP %s %s' % (st, (body or '')[:200])
    uid = _xml_tag(body, 'UploadId')
    if not uid:
        return None, 'initiate 无 UploadId: %s' % (body or '')[:200]
    # 跨境链路单块 1MB 要几十秒, 串行传 18MB 会到 20 分钟; 4 路并发压到 5 分钟级
    parts = []
    total_chunks = (size + PART_SIZE - 1) // PART_SIZE

    def _put_part(num, chunk):
        for attempt in range(3):
            try:
                pst, phd, pbody = _cos_raw(
                    'PUT', key, query={'partNumber': num, 'uploadId': uid}, body=chunk,
                    headers={'Content-Type': 'application/octet-stream'}, timeout=300)
            except Exception as e:
                log('    [warn] 分块 %d/%d 第 %d 次异常: %s'
                    % (num, total_chunks, attempt + 1, str(e)[:120]))
                time.sleep(2)
                continue
            if pst == 200:
                return (num, (phd.get('ETag') or phd.get('Etag') or '').strip())
            log('    [warn] 分块 %d/%d 第 %d 次 HTTP %s %s'
                % (num, total_chunks, attempt + 1, pst, (pbody or '')[:120]))
            time.sleep(2)
        raise RuntimeError('分块 %d 上传失败' % num)

    try:
        jobs = []
        with open(local, 'rb') as f:
            num = 1
            while True:
                chunk = f.read(PART_SIZE)
                if not chunk:
                    break
                jobs.append((num, chunk))
                num += 1
        done = 0
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(_put_part, n, c) for n, c in jobs]
            for fu in as_completed(futs):
                parts.append(fu.result())
                done += 1
                if done % 5 == 0 or done == len(jobs):
                    log('    [mpu] %d/%d 块完成' % (done, len(jobs)))
        parts.sort()
        xml = '<CompleteMultipartUpload>' + ''.join(
            '<Part><PartNumber>%d</PartNumber><ETag>%s</ETag></Part>' % (pn, et)
            for pn, et in parts) + '</CompleteMultipartUpload>'
        st, hd, body = _cos_raw('POST', key, query={'uploadId': uid}, body=xml.encode('utf-8'),
                                headers={'Content-Type': 'application/xml'}, timeout=180)
        if st != 200:
            raise RuntimeError('complete HTTP %s %s' % (st, (body or '')[:200]))
    except Exception as e:
        try:
            _cos_raw('DELETE', key, query={'uploadId': uid}, timeout=60)
        except Exception:
            pass
        return None, str(e)[:200]
    log('    [mpu] 分块上传完成 %s (%d 块, %d bytes)' % (key, len(parts), size))
    return 200, ''

def cos_put(local, key, cache_control=None, force=False, disposition=None):
    """上传一个本地文件到 COS; 已存在且大小一致则跳过。返回 (ok, skipped_or_msg)。

    disposition: Content-Disposition 元数据。国内直链用 .apk.bin 这类可下载后缀,
                 靠它让浏览器保存成真正的 .apk 文件名, 用户无需手动改名。
    """
    if not os.path.isfile(local):
        return False, '文件不存在: %s' % local
    size = os.path.getsize(local)
    if size <= 0:
        return False, '文件为空: %s' % local
    if not force:
        try:
            remote = _head_size(key)
        except Exception as e:
            log('    [warn] HEAD 预检失败(继续上传): %s' % e)
            remote = None
        if remote == size:
            log('    [skip] %s 已存在且大小一致(%d bytes)' % (key, size))
            return True, 'skipped'
    with open(local, 'rb') as f:
        data = f.read()
    headers = {'Content-Type': _ctype(local), 'Content-Length': str(size)}
    if cache_control:
        headers['Cache-Control'] = cache_control
    if disposition:
        headers['Content-Disposition'] = disposition
    # V10.33.6: 大文件走自研分块上传(1MB/块, 抗跨境断链); 失败再退回单次 PUT
    status, body = None, ''
    if size >= 4 * 1024 * 1024:
        try:
            got = _multipart_put(local, key, _ctype(local), cache_control, size,
                                 extra_headers=headers)
        except Exception as e:
            log('    [warn] 分块上传异常(回退单次 PUT): %s' % str(e)[:160])
            got = None
        if got and got[0] == 200:
            status, body = got
        elif got:
            log('    [warn] 分块上传失败(%s), 回退单次 PUT' % got[1])
    if status is None:
        status, body = _cos_send('PUT', key, data, headers, timeout=600, retries=2)
    if status not in (200, 204):
        return False, 'PUT %s -> HTTP %s %s' % (key, status, (body or '')[:200])
    # 上传后复核大小, 避免"返回 200 但对象不完整"
    try:
        got = _head_size(key)
    except Exception as e:
        return False, '上传后 HEAD 失败: %s' % e
    if got != size:
        return False, '上传后大小不符: %s = %s, 期望 %s' % (key, got, size)
    log('    [put] %s (%d bytes) -> %s' % (key, size, public_url(key)))
    return True, public_url(key)


def gh_json(args):
    out = subprocess.run(['gh'] + args, cwd=ROOT, capture_output=True)
    if out.returncode != 0:
        raise RuntimeError('gh %s 失败: %s' % (' '.join(args), (out.stderr or b'').decode('utf-8', 'replace')[:300]))
    return json.loads(out.stdout.decode('utf-8') or '{}')


def _rel_keys(tag, name):
    return '%s/%s/%s' % (PREFIX, tag, name)


# COS 默认域名禁止公开分发 .apk/.ipa(403 DownloadForbidden, 实测), 但 .apk.bin/.ipa.bin
# 可以匿名下载。所以安装包双写一份 .bin 直链, 靠 Content-Disposition 让浏览器
# 仍然保存成 .apk/.ipa, App 内下载也照旧按真名落盘安装。
PUBLIC_SUFFIX = {'.apk': '.apk.bin', '.ipa': '.ipa.bin'}


def public_key_for(key):
    low = key.lower()
    for ext, suffix in PUBLIC_SUFFIX.items():
        if low.endswith(ext):
            return key + '.bin'
    return None


def _disposition(name):
    return 'attachment; filename="%s"' % name


def upload_release(tag, apk=None, sha=None, ipa=None, force=False, write_version=True):
    """上传一个版本的安装包, 并回写 version.json 的 cos 字段。"""
    tag = tag if tag.startswith('v') else 'v' + tag
    ver = tag.lstrip('v')
    result = {'tag': tag, 'version': ver, 'uploaded': [], 'skipped': [], 'errors': []}
    for local, kind in ((apk, 'apk'), (sha, 'sha256'), (ipa, 'ipa')):
        if not local:
            continue
        if not os.path.isfile(local):
            result['errors'].append('%s: 文件不存在 %s' % (kind, local))
            continue
        key = _rel_keys(tag, os.path.basename(local))
        ok, msg = cos_put(local, key, force=force)
        if not ok:
            result['errors'].append('%s: %s' % (kind, msg))
            continue
        (result['skipped'] if msg == 'skipped' else result['uploaded']).append(key)
        pkey = public_key_for(key)
        if pkey:
            name = os.path.basename(local)
            ok2, msg2 = cos_put(local, pkey, force=force, disposition=_disposition(name))
            if not ok2:
                result['errors'].append('%s(国内直链): %s' % (kind, msg2))
            else:
                (result['skipped'] if msg2 == 'skipped' else result['uploaded']).append(pkey)
    if write_version and not result['errors']:
        write_version_json(ver, result)
    return result


def write_version_json(ver, result=None):
    """把 COS 直链写进 version.json(只更新 cos* 字段, 不动 downloadUrl)。"""
    if not os.path.isfile(VERSION_FILE):
        log('[version] 找不到 version.json, 跳过回写')
        return None
    with open(VERSION_FILE, encoding='utf-8') as f:
        data = json.load(f)
    if str(data.get('version')) != str(ver):
        log('[version] version.json 当前是 %s, 与本次同步 %s 不一致, 跳过回写(避免指错版本)'
            % (data.get('version'), ver))
        return None
    tag = 'v' + str(ver)
    base = '%s/%s' % (PREFIX, tag)
    apk_name = 'tcg_poweroff_v%s.apk' % ver
    ipa_name = 'tcg_poweroff_v%s_ios.ipa' % ver
    # 默认域名下 .apk 直链会 403, 直链一律用 .bin 形态(Content-Disposition 保证文件名)
    data['cosUrl'] = public_url('%s/%s.bin' % (base, apk_name))
    data['cosDownloadName'] = apk_name
    data['cosStorageUrl'] = public_url('%s/%s' % (base, apk_name))
    data['cosSha256Url'] = public_url('%s/%s.sha256' % (base, apk_name))
    data['cosIpaUrl'] = public_url('%s/%s.bin' % (base, ipa_name))
    data['cosVersionUrl'] = public_url('%s/version.json' % PREFIX)
    data['cosSyncedAt'] = __import__('datetime').datetime.now(
        __import__('datetime').timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    with open(VERSION_FILE, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write('\n')
    log('[version] 已回写 cosUrl/cosSha256Url/cosIpaUrl/cosVersionUrl -> %s' % ver)
    return data


def publish_version_mirror():
    """把仓库里的 version.json 传到 COS, 作为国内更新检测源。"""
    if not os.path.isfile(VERSION_FILE):
        return False, '找不到 version.json'
    ok, msg = cos_put(VERSION_FILE, '%s/version.json' % PREFIX,
                      cache_control='no-cache, max-age=60', force=True)
    return ok, msg


def sync_history(limit=30, force=False):
    """把 GitHub Release 历史安装包逐个同步到 COS(已存在且大小一致则跳过)。"""
    tag_ver = _read_version()
    log('[history] 读取 Release 列表(最近 %d 个)…' % limit)
    releases = gh_json(['release', 'list', '--limit', str(limit), '--json', 'tagName,isDraft'])
    total_up, total_skip, failed = 0, 0, []
    for rel in releases:
        tag = rel.get('tagName') or ''
        if not tag or rel.get('isDraft'):
            continue
        try:
            detail = gh_json(['release', 'view', tag, '--json', 'assets'])
        except Exception as e:
            failed.append('%s: 读取资产失败 %s' % (tag, e))
            continue
        names = [a.get('name') for a in (detail.get('assets') or [])
                 if (a.get('name') or '').endswith(('.apk', '.ipa', '.sha256'))]
        if not names:
            log('[history] %s 无安装包资产, 跳过' % tag)
            continue
        with tempfile.TemporaryDirectory() as tmp:
            for name in names:
                local = os.path.join(tmp, name)
                if not os.path.isfile(local):
                    r = subprocess.run(['gh', 'release', 'download', tag, '-p', name, '-D', tmp, '--clobber'],
                                       cwd=ROOT, capture_output=True)
                    if r.returncode != 0:
                        failed.append('%s/%s: 下载失败 %s' % (tag, name, (r.stderr or b'').decode('utf-8', 'replace')[:160]))
                        continue
                key = _rel_keys(tag, name)
                ok, msg = cos_put(local, key, force=force)
                if not ok:
                    failed.append('%s/%s: %s' % (tag, name, msg))
                    continue
                if msg == 'skipped':
                    total_skip += 1
                else:
                    total_up += 1
                pkey = public_key_for(key)
                if pkey:
                    ok2, msg2 = cos_put(local, pkey, force=force,
                                        disposition=_disposition(name))
                    if not ok2:
                        failed.append('%s/%s(国内直链): %s' % (tag, name, msg2))
                    elif msg2 == 'skipped':
                        total_skip += 1
                    else:
                        total_up += 1
    log('[history] 完成: 新上传 %d, 已存在跳过 %d, 失败 %d' % (total_up, total_skip, len(failed)))
    for f in failed:
        log('    [fail] %s' % f)
    # 顺手刷新 COS 上的 version.json 镜像, 让国内检测源始终指向当前线上版本
    ok, msg = publish_version_mirror()
    log('[history] version.json 镜像: %s' % ('ok ' + str(msg) if ok else 'fail ' + str(msg)))
    if tag_ver:
        log('[history] 本地 version.json 版本 = %s' % tag_ver)
    return 0 if not failed else 1


def _read_version():
    try:
        with open(VERSION_FILE, encoding='utf-8') as f:
            return str(json.load(f).get('version') or '')
    except Exception:
        return ''


def main():
    ap = argparse.ArgumentParser(description='安装包同步到 COS + 回写国内直链')
    ap.add_argument('--tag', help='版本 tag, 如 v10.33.6(不传则用 version.json 的版本)')
    ap.add_argument('--apk')
    ap.add_argument('--sha256')
    ap.add_argument('--ipa')
    ap.add_argument('--force', action='store_true', help='已存在也重新上传')
    ap.add_argument('--sync-history', action='store_true', help='同步历史 Release 安装包')
    ap.add_argument('--limit', type=int, default=30, help='历史同步最多处理多少个 Release')
    ap.add_argument('--publish-version', action='store_true', help='只上传 version.json 镜像')
    ap.add_argument('--no-version-write', action='store_true', help='不回写 version.json')
    args = ap.parse_args()

    if not env('TCG_COS_SECRET_ID') or not env('TCG_COS_SECRET_KEY'):
        log('[error] 缺少 COS 密钥(TCG_COS_SECRET_ID / TCG_COS_SECRET_KEY)')
        return 2

    rc = 0
    if args.sync_history:
        rc = sync_history(args.limit, args.force)

    if args.apk or args.sha256 or args.ipa:
        ver = (args.tag or '').lstrip('v') or _read_version()
        if not ver:
            log('[error] 无法确定版本(tag/version.json 都为空)')
            return 2
        res = upload_release('v' + ver, args.apk, args.sha256, args.ipa,
                             force=args.force, write_version=not args.no_version_write)
        if res['errors']:
            for e in res['errors']:
                log('    [error] %s' % e)
            rc = 1
        if not args.no_version_write and not res['errors']:
            ok, msg = publish_version_mirror()
            if not ok:
                log('[error] version.json 镜像上传失败: %s' % msg)
                rc = 1

    if args.publish_version and not (args.apk or args.sha256 or args.ipa or args.sync_history):
        ok, msg = publish_version_mirror()
        if not ok:
            log('[error] version.json 镜像上传失败: %s' % msg)
            rc = 1
    return rc


if __name__ == '__main__':
    sys.exit(main())
