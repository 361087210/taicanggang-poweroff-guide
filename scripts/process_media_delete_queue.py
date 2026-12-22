#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
process_media_delete_queue.py — 资源库「硬删除」后台清理作业（V10.28.4）

背景:
  App 端「移出资源库」分软删除（回收站，可恢复）与硬删除（彻底删除）。
  硬删除只做三件本地能保证的事: 立刻隐藏、回收站留审计记录、把待清理项写入
  飞书「APP数据备份/media_delete_queue.json」。真正的文件清理由本脚本执行，
  由 .github/workflows/media-hard-delete.yml 每 15 分钟触发。

一次消费对一个路径做的事:
  1. COS: 照片 key = 相对路径; 视频 key = media-library/baseline/<Release 资产名>
  2. 飞书云盘: APP数据备份/<vehicle_images|vehicle_videos>/<车型目录>/<文件>
  3. GitHub: 照片 git rm; 视频删除 media-videos Release 资产并清掉直链映射
  4. 重建索引: media_library.json + vehicle_media_mapping/manifest
  5. 回写队列状态(done/error)到飞书, App 下次拉取即可看到进度

为什么不在 App 里直删: COS 与 GitHub 的写权限都在 CI Secrets，客户端只有飞书凭据；
队列让删除成为幂等的后台作业 —— 弱网/离线/App 被杀都不会丢删除意图。

用法:
  export FEISHU_APP_ID=... FEISHU_APP_SECRET=...
  export TCG_COS_SECRET_ID=... TCG_COS_SECRET_KEY=...
  export GH_TOKEN=ghp_xxx              # 需要 repo contents:write
  python scripts/process_media_delete_queue.py [--dry-run] [--probe] [--enqueue PATH...] [--max-items N]

退出码: 0 = 无待处理/全部成功; 1 = 至少一条失败(下轮自动重试)
"""
import argparse
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERSION_FILE = os.path.join(ROOT, 'version.json')
QUEUE_NAME = 'media_delete_queue.json'
DATA_FOLDER_NAME = 'APP数据备份'
RELEASE_TAG = 'media-videos'
OWNER = '361087210'
REPO = 'taicanggang-poweroff-guide'

COS_BUCKET = os.environ.get('TCG_COS_BUCKET', 'tcg-poweroff-guide-1539213542')
COS_REGION = os.environ.get('TCG_COS_REGION', 'ap-shanghai')
COS_HOST = '%s.cos.%s.myqcloud.com' % (COS_BUCKET, COS_REGION)

FEISHU_BASE = 'https://open.feishu.cn/open-apis'


VIDEO_EXTS = ('.mp4', '.mov', '.m4v', '.webm')


def is_bare_video_asset(path):
    """资源库里的视频条目 path 可能是裸资产名(tcgv_xxx.mp4)而非完整键。"""
    p = (path or '').strip('/')
    return ('/' not in p) and p.lower().endswith(VIDEO_EXTS)


# 可删除的路径白名单: 只有这三类前缀(本地媒体目录 + COS 视频桶内目录)。
# 单独抽成函数/常量, 让"白名单"成为可被测试直接断言的行为, 而不是散落在
# 处理函数里的内联条件 —— 否则改写实现写法就会让测试误红(V10.34.2)。
ALLOWED_PATH_PREFIXES = ('vehicle_images/', 'vehicle_videos/', 'media-library/baseline/')


def is_allowed_path(path):
    """删除入参是否落在允许的媒体路径范围内。

    允许: vehicle_images/<车型>/<文件>、vehicle_videos/<车型>/<文件>、
          media-library/baseline/<资产>.mp4、裸视频资产名(tcgv_xxx.mp4)。
    其余一律拒绝: 绝对路径、../ 穿越、其它目录(含 release/、web-data/ 等)、
          形似前缀的旁路(vehicle_images_evil/...)。
    """
    p = (path or '').strip()
    if not p:
        return False
    if p.startswith('/') or p.startswith('\\') or ':' in p.split('/')[0]:
        return False
    if '..' in p.replace('\\', '/').split('/'):
        return False
    return p.startswith(ALLOWED_PATH_PREFIXES) or is_bare_video_asset(path)


def log(msg):
    sys.stdout.write(str(msg) + '\n')
    sys.stdout.flush()


def env(name):
    return os.environ.get(name, '').strip()


# ---------------------------------------------------------------- 飞书
class Feishu(object):
    def __init__(self):
        self.app_id = env('FEISHU_APP_ID')
        self.app_secret = env('FEISHU_APP_SECRET')
        self.root = env('FEISHU_FOLDER_TOKEN') or self._root_from_version()
        self.token = ''

    @staticmethod
    def _root_from_version():
        try:
            with open(VERSION_FILE, 'r', encoding='utf-8') as f:
                cfg = json.load(f).get('feishuConfig') or {}
            return cfg.get('folderToken') or cfg.get('folder') or ''
        except Exception:
            return ''

    def ready(self):
        return bool(self.app_id and self.app_secret and self.root)

    def auth(self):
        body = json.dumps({'app_id': self.app_id, 'app_secret': self.app_secret}).encode()
        req = urllib.request.Request(
            FEISHU_BASE + '/auth/v3/tenant_access_token/internal',
            data=body, headers={'Content-Type': 'application/json'}, method='POST')
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read().decode('utf-8'))
        if data.get('code') != 0:
            raise RuntimeError('飞书鉴权失败: %s' % data.get('msg'))
        self.token = data.get('tenant_access_token', '')
        return self.token

    def _headers(self):
        return {'Authorization': 'Bearer ' + self.token}

    def _json(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        headers = self._headers()
        if data is not None:
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(FEISHU_BASE + path, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read().decode('utf-8'))

    def children(self, folder_token):
        out = []
        page = ''
        for _ in range(20):
            q = '?folder_token=%s&page_size=200' % urllib.parse.quote(folder_token)
            if page:
                q += '&page_token=' + urllib.parse.quote(page)
            data = self._json('GET', '/drive/v1/files' + q)
            if data.get('code') != 0:
                raise RuntimeError('列目录失败: %s' % data.get('msg'))
            d = data.get('data') or {}
            out.extend(d.get('files') or [])
            page = d.get('next_page_token') or ''
            if not d.get('has_more') or not page:
                break
        return out

    def create_folder(self, parent_token, name):
        data = self._json('POST', '/drive/v1/files/create_folder',
                          {'name': name, 'folder_token': parent_token})
        if data.get('code') != 0:
            raise RuntimeError('创建目录失败: %s' % data.get('msg'))
        return (data.get('data') or {}).get('token') or ''

    def child(self, folder_token, name, kind=None):
        for f in self.children(folder_token):
            if f.get('name') != name:
                continue
            if kind and f.get('type') != kind:
                continue
            return f
        return None

    def download(self, file_token):
        req = urllib.request.Request(
            FEISHU_BASE + '/drive/v1/files/%s/download' % file_token,
            headers=self._headers(), method='GET')
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.read()

    def delete(self, file_token):
        data = self._json('DELETE', '/drive/v1/files/%s?type=file' % file_token)
        if data.get('code') != 0:
            raise RuntimeError('删除文件失败: %s' % data.get('msg'))

    def upload(self, folder_token, name, payload):
        boundary = '----tcgqueue%s' % hashlib.sha1(str(time.time()).encode()).hexdigest()[:12]
        fields = {
            'file_name': name,
            'parent_type': 'explorer',
            'parent_node': folder_token,
            'size': str(len(payload)),
        }
        body = b''
        for k, v in fields.items():
            body += ('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n'
                     % (boundary, k, v)).encode('utf-8')
        body += ('--%s\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\n'
                 'Content-Type: application/json\r\n\r\n' % (boundary, name)).encode('utf-8')
        body += payload + ('\r\n--%s--\r\n' % boundary).encode('utf-8')
        req = urllib.request.Request(
            FEISHU_BASE + '/drive/v1/files/upload_all', data=body,
            headers={'Authorization': 'Bearer ' + self.token,
                     'Content-Type': 'multipart/form-data; boundary=' + boundary},
            method='POST')
        with urllib.request.urlopen(req, timeout=120) as r:
            data = json.loads(r.read().decode('utf-8'))
        if data.get('code') != 0:
            raise RuntimeError('上传文件失败: %s' % data.get('msg'))


# ---------------------------------------------------------------- COS
def cos_signature(secret_id, secret_key, method, key, host, now=None, uri=None, query=None):
    """腾讯云 COS 请求签名(q-sign-algorithm=sha1, 只签 host 头)。

    uri 为参与签名的路径形态, 默认按百分号编码; 含非 ASCII 的 key 需要传原始路径,
    见 cos_delete 里的两种形态试探。

    query: 分块上传(uploadId/partNumber/uploads)这类带查询串的请求需要一并签名,
           参数名小写后按字典序拼进 q-url-param-list。
    """
    start = int(now if now is not None else time.time()) - 60
    end = start + 900
    key_time = '%d;%d' % (start, end)
    sign_key = hmac.new(secret_key.encode(), key_time.encode(), hashlib.sha1).hexdigest()
    uri = uri if uri is not None else '/' + urllib.parse.quote(key, safe='/~')
    pairs = sorted(((str(k).lower(), str(v)) for k, v in (query or {}).items()),
                   key=lambda kv: kv[0])
    qs = '&'.join('%s=%s' % (k, urllib.parse.quote(v, safe='-_.~')) for k, v in pairs)
    qlist = ';'.join(k for k, _ in pairs)
    http_string = '%s\n%s\n%s\nhost=%s\n' % (method.lower(), uri, qs, host)
    string_to_sign = 'sha1\n%s\n%s\n' % (key_time, hashlib.sha1(http_string.encode()).hexdigest())
    signature = hmac.new(sign_key.encode(), string_to_sign.encode(), hashlib.sha1).hexdigest()
    return ('q-sign-algorithm=sha1&q-ak=%s&q-sign-time=%s&q-key-time=%s'
            '&q-header-list=host&q-url-param-list=%s&q-signature=%s'
            % (secret_id, key_time, key_time, qlist, signature))


def _cos_code(body):
    m = re.search(r'<Code>([^<]+)</Code>', body or '')
    return m.group(1) if m else (body or '')[:120]


def _cos_send(method, key, body=None, extra_headers=None, timeout=60, retries=1, query=None):
    """签名发一个 COS 请求, 返回 (http_status, 响应文本); 签名不匹配时换 Uri 形态重试。

    请求路径一律发百分号编码形式(HTTP 请求行不能带非 ASCII), 但签名用的 Uri 形态
    因 key 而异: 纯 ASCII 路径两种形态相同; 含中文等非 ASCII 时 COS 按解码后的路径
    校验, 必须先按原始路径签。

    timeout / retries 供大文件上传使用: 安装包(十几 MB)在跨境链路上 60s 写超时
    是常态, 调用方可放大超时并自动重试。
    """
    secret_id = env('TCG_COS_SECRET_ID')
    secret_key = env('TCG_COS_SECRET_KEY')
    if not secret_id or not secret_key:
        raise RuntimeError('缺少 COS 密钥(TCG_COS_SECRET_ID / TCG_COS_SECRET_KEY)')
    encoded = '/' + urllib.parse.quote(key, safe='/~')
    raw = '/' + key
    forms = [raw, encoded] if raw != encoded else [encoded]
    qs = ''
    if query:
        qs = '?' + '&'.join('%s=%s' % (k, urllib.parse.quote(str(v), safe='-_.~'))
                            for k, v in sorted(query.items(), key=lambda kv: str(kv[0]).lower()))
    url = 'https://%s%s%s' % (COS_HOST, encoded, qs)
    for i, uri in enumerate(forms):
        hdrs = {
            'Host': COS_HOST,
            'Authorization': cos_signature(secret_id, secret_key, method, key, COS_HOST,
                                           uri=uri, query=query),
        }
        if extra_headers:
            hdrs.update(extra_headers)
        left = retries
        while True:
            req2 = urllib.request.Request(url, data=body, headers=hdrs, method=method)
            try:
                with urllib.request.urlopen(req2, timeout=timeout) as r:
                    return r.status, r.read().decode('utf-8', 'replace')
            except urllib.error.HTTPError as e:
                text = e.read().decode('utf-8', 'replace')[:600]
                if e.code == 403 and _cos_code(text) == 'SignatureDoesNotMatch' and i + 1 < len(forms):
                    break
                return e.code, text
            except Exception as e:
                # 写超时/连接重置等瞬时错误: 有限次重试后上抛, 由调用方记为失败
                if left > 0:
                    left -= 1
                    time.sleep(3)
                    continue
                raise RuntimeError('COS %s 写超时/网络错误(%s): %s' % (method, key, e))
    return 403, ''


def cos_delete(key):
    """删除一个 COS 对象; 404 视为已删除(幂等)。缺密钥抛错由调用方记 error。"""
    status, body = _cos_send('DELETE', key)
    if status in (200, 204, 404):
        return
    raise RuntimeError('COS 删除返回 HTTP %s %s' % (status, _cos_code(body)))


def cos_head(key):
    """对象是否存在。True=存在, False=不存在, 其它状态抛错。

    V10.33.4【COS 删除必须可验证】: 旧版只发 DELETE 并把 404 当成功 ——
    如果 key 算错(视频资产名与资源库对象名不一致), DELETE 拿到的 404 不是
    "删掉了"而是"根本没这个对象", 真实对象一直躺在桶里, 队列却记 done。
    现在删除前后都 HEAD 一次, 只有"删前存在 → 删后 404"才算真删掉。
    """
    status, body = _cos_send('HEAD', key)
    if status == 200:
        return True
    if status == 404:
        return False
    raise RuntimeError('COS HEAD %s -> HTTP %s %s' % (key, status, _cos_code(body)))


_COS_LIST_CACHE = {}


def cos_list(prefix, max_keys=1000):
    """列对象(仅 key)。需要策略允许 GET Bucket; 无权限时抛错由调用方降级。"""
    if prefix in _COS_LIST_CACHE:
        return _COS_LIST_CACHE[prefix]
    secret_id = env('TCG_COS_SECRET_ID')
    secret_key = env('TCG_COS_SECRET_KEY')
    if not secret_id or not secret_key:
        raise RuntimeError('缺少 COS 密钥')
    q = 'prefix=%s&max-keys=%d' % (urllib.parse.quote(prefix), max_keys)
    url = 'https://%s/?%s' % (COS_HOST, q)
    auth = cos_signature(secret_id, secret_key, 'GET', '', COS_HOST, uri='/')
    req = urllib.request.Request(url, headers={'Host': COS_HOST, 'Authorization': auth}, method='GET')
    with urllib.request.urlopen(req, timeout=60) as r:
        xml = r.read().decode('utf-8', 'replace')
    keys = re.findall(r'<Key>([^<]+)</Key>', xml)
    _COS_LIST_CACHE[prefix] = keys
    return keys


def cos_keys_for(path, kind, rel_map, allow_list=True):
    """一个媒体路径在 COS 里所有可能的 key。

    照片: key 就是相对路径(资源库上传时前端已统一补 vehicle_images/ 前缀)。
    视频: Release 资产名不一定等于资源库对象名，所以候选 = 映射名 / 原文件名,
          再叠加 baseline 前缀下的真实同名对象(命名漂移的历史资产)。
    """
    name = os.path.basename(path)
    out = []
    # V10.33.6 真凶修复: 资源库视频条目在索引里的 path 是裸资产名(tcgv_xxx.mp4),
    #   旧版不认这个形态 —— 既不是 vehicle_videos/ 也不是 media-library/, 于是按
    #   "照片"原样删桶根同名 key(不存在) → 404 当成功 → baseline 真对象永远删不掉。
    if path.startswith('media-library/baseline/'):
        kind = 'video'
        if path not in out:
            out.append(path)
    elif is_bare_video_asset(path):
        kind = 'video'
    if kind == 'video':
        assets = {}
        try:
            assets = cached_assets()
        except Exception:
            assets = {}
        cand = [c for c in asset_candidates(path, rel_map) if (not assets or c in assets)]
        for c in cand or [name]:
            k = 'media-library/baseline/%s' % c
            if k not in out:
                out.append(k)
        if allow_list:
            # V10.33.4: 视频兜底按"去扩展名"比较——转码/命名漂移会让桶里的对象
            # 变成 .mp4/.mov 而台账里还写着旧后缀, 精确比 basename 会漏删。
            target_stem = _stem_key(name)
            try:
                for k in cos_list('media-library/baseline/'):
                    if k not in out and _stem_key(os.path.basename(k)) == target_stem:
                        out.append(k)
            except Exception as e:
                log('    [warn] COS 列表不可用, 仅按候选 key 处理: %s' % e)
    else:
        out.append(path)
        # V10.33.4【COS 删不掉的真凶之一】: 照片 key 理论上等于相对路径, 但历史上传
        # 存在目录名/文件名归一化差异(编码、空白、大小写、重名加后缀), 按 path 删
        # 会在 404 上"成功", 真对象仍躺在桶里。这里对同目录做一次 basename 兜底匹配。
        if allow_list:
            folder = path.rsplit('/', 1)[0] + '/' if '/' in path else ''
            try:
                target = _basename_key(name)
                for k in cos_list(folder):
                    if k not in out and _basename_key(os.path.basename(k)) == target:
                        out.append(k)
            except Exception as e:
                log('    [warn] COS 列表不可用, 仅按 path 删除: %s' % e)
    return out


def _stem_key(name):
    """去扩展名的归一化 basename(视频转码/后缀漂移时用它匹配)。"""
    return os.path.splitext(_basename_key(name))[0]


def _basename_key(name):
    """文件名归一化: 去全部空白、NFC 统一、小写, 用于识破同名漂移对象。

    历史上传真机漂移的三种形态: 文件名中间被插空格、Unicode 编码不同(NFC/NFD)、
    扩展名大小写不同。归一化后比较 basename 才能把它们找回来删掉。
    """
    import unicodedata
    txt = unicodedata.normalize('NFC', str(name or ''))
    txt = re.sub(r'\s+', '', txt)
    return txt.lower()


def cos_probe():
    """自检 COS 全链路: 写一个临时对象 → 读回 → 删除 → 确认已删。

    只碰 `_probe/` 前缀下自己创建的临时 key, 不读取也不删除任何业务对象。
    需要策略里有 cos:PutObject / cos:HeadObject / cos:DeleteObject:
      任意一步 403 AccessDenied  → 对应动作没授权
      403 InvalidAccessKeyId / SignatureDoesNotMatch → 密钥不对
      404 NoSuchBucket           → 桶名或地域不对
    """
    secret_id = env('TCG_COS_SECRET_ID')
    secret_key = env('TCG_COS_SECRET_KEY')
    key = '_probe/verify-%d.txt' % int(time.time())
    payload = b'tcg-media-hard-delete-probe'
    log('[probe] bucket=%s region=%s key=%s' % (COS_BUCKET, COS_REGION, key))
    log('[probe] 密钥注入: id=%s key=%s' % ('有' if secret_id else '缺', '有' if secret_key else '缺'))
    if not secret_id or not secret_key:
        log('[probe] FAIL 缺少 TCG_COS_SECRET_ID / TCG_COS_SECRET_KEY')
        return 1

    def fail(msg, code=''):
        log('[probe] FAIL %s%s' % (msg, (' (' + code + ')') if code else ''))
        try:
            _cos_send('DELETE', key)     # 尽力清理临时对象
        except Exception:
            pass
        return 1

    try:
        st, body = _cos_send('PUT', key, payload)
    except Exception as e:
        log('[probe] FAIL 请求异常: %s' % e)
        return 1
    log('[probe] PUT    -> HTTP %s %s' % (st, _cos_code(body)))
    if st not in (200, 204):
        return fail('写入失败, 策略可能缺 cos:PutObject', _cos_code(body))

    st, body = _cos_send('HEAD', key)
    log('[probe] HEAD   -> HTTP %s' % st)
    if st != 200:
        return fail('写入后读不到, 策略可能缺 cos:HeadObject', _cos_code(body))

    st, body = _cos_send('DELETE', key)
    log('[probe] DELETE -> HTTP %s %s' % (st, _cos_code(body)))
    if st not in (200, 204):
        return fail('删除失败, 策略可能缺 cos:DeleteObject', _cos_code(body))

    st, body = _cos_send('HEAD', key)
    log('[probe] HEAD   -> HTTP %s (期望 404)' % st)
    if st != 404:
        return fail('删除后仍可读取, COS 侧未真正生效')

    log('[probe] PASS 写入/读取/删除全链路正常, 临时对象已清理')
    return 0


def _bucket_index(prefixes):
    """一次性把若干前缀下的对象名读进内存, 避免逐个媒体发 List 请求(306 条会跑几分钟)。"""
    idx = {}
    for prefix in prefixes:
        try:
            idx[prefix] = set(k for k in cos_list(prefix, max_keys=1000) if not k.endswith('/'))
        except Exception as e:
            log('[audit] 前缀 %s 列举失败: %s' % (prefix, e))
            idx[prefix] = set()
    return idx


def _match_keys(path, kind, rel_map, idx):
    """用内存索引判断一条媒体在桶里到底有哪些对象(不删, 只判断存不存在)。"""
    name = os.path.basename(path)
    hit = []
    if path.startswith('media-library/baseline/'):
        kind = 'video'
    elif is_bare_video_asset(path):
        kind = 'video'
    if kind == 'video':
        base = idx.get('media-library/baseline/', set())
        for c in asset_candidates(path, rel_map) or [name]:
            k = 'media-library/baseline/%s' % c
            if k in base:
                hit.append(k)
        stem = _stem_key(name)
        for k in base:
            if k not in hit and _stem_key(os.path.basename(k)) == stem:
                hit.append(k)
    else:
        images = idx.get('vehicle_images/', set())
        if path in images:
            hit.append(path)
        folder = path.rsplit('/', 1)[0] + '/' if '/' in path else ''
        target = _basename_key(name)
        for k in images:
            if k not in hit and k.startswith(folder) and _basename_key(os.path.basename(k)) == target:
                hit.append(k)
    return hit


def audit_keys(feishu, data_folder, rel_map):
    """现场诊断: 桶内真实 key 分布 vs 资源库/队列每条 path 能否命中对象。

    回答"为什么用户删掉的媒体还在桶里": 命中 0 个对象说明客户端记录的路径与桶内
    命名对不上(视频最常见), 后台再怎么删也删不到。只读, 不删任何对象。
    """
    log('[audit] 桶=%s 地域=%s' % (COS_BUCKET, COS_REGION))
    idx = _bucket_index(('vehicle_images/', 'vehicle_videos/', 'media-library/baseline/'))
    for prefix in ('vehicle_images/', 'vehicle_videos/', 'media-library/baseline/'):
        keys = sorted(idx.get(prefix, ()))
        log('[audit] 前缀 %-26s 对象数=%d' % (prefix, len(keys)))
        for k in keys[:8]:
            log('[audit]    · %s' % k)
    if not env('TCG_COS_SECRET_ID'):
        return 1

    # 资源库现有媒体命中率: "删了还看得见"的核心指标
    try:
        with open(os.path.join(ROOT, 'media_library.json'), 'r', encoding='utf-8') as f:
            assets = (json.load(f) or {}).get('assets') or []
    except Exception as e:
        log('[audit] 资源库读取失败: %s' % e)
        assets = []

    stat = {'photo': [0, 0], 'video': [0, 0]}
    misses = []
    for a in assets:
        path = a.get('path') or ''
        if not path:
            continue
        kind = a.get('kind') or kind_of(path, None)
        if kind not in stat:
            continue
        stat[kind][1] += 1
        hit = _match_keys(path, kind, rel_map, idx)
        if hit:
            stat[kind][0] += 1
        elif kind == 'video':
            misses.append((path, list(asset_candidates(path, rel_map))))
    log('[audit] 资源库命中: 照片 %d/%d, 视频 %d/%d' % (
        stat['photo'][0], stat['photo'][1], stat['video'][0], stat['video'][1]))
    for path, cand in misses[:10]:
        log('[audit] 视频未命中: %s  候选=%s' % (path, cand))

    qf = feishu.child(data_folder, QUEUE_NAME, 'file')
    if not qf:
        log('[audit] 没有队列文件')
        return 0
    try:
        queue = json.loads(feishu.download(qf['token']).decode('utf-8'))
    except Exception as e:
        log('[audit] 队列读取失败: %s' % e)
        return 1

    items = queue.get('items') or []
    log('[audit] 队列共 %d 条' % len(items))
    zero, alive = [], []
    for it in items:
        path = it.get('path') or ''
        if not path:
            continue
        kind = kind_of(path, it.get('kind'))
        hit = _match_keys(path, kind, rel_map, idx)
        log('[audit] %-6s %-6s 桶内对象=%d %s%s' % (
            it.get('status'), kind, len(hit), path,
            (('  命中:' + ', '.join(hit)) if hit else '')))
        if it.get('status') == 'done' and hit:
            alive.append(path)
        if not hit:
            zero.append(path)
    log('[audit] 汇总: 队列 %d 条, 桶内找不到对象的 %d 条, 状态 done 但对象仍在 %d 条'
        % (len(items), len(zero), len(alive)))
    for p_ in zero:
        log('[audit] 桶内无对应对象: %s' % p_)
    for p_ in alive:
        log('[audit] 假删除(状态 done 但对象还在): %s' % p_)
    return 0


def _norm_cos_key(raw):
    """把用户给的 URL / 带前导斜杠的 key 统一成桶内相对 key。"""
    s = (raw or '').strip().strip('"\'')
    if not s:
        return ''
    if '://' in s:
        s = urllib.parse.urlsplit(s).path
    return urllib.parse.unquote(s).lstrip('/')


def list_keys(prefix):
    """只读: 列出桶内某前缀下所有 key(不截断), 供现场核对"桶里有、索引里没有"的对象。"""
    prefix = (prefix or '').strip()
    try:
        keys = cos_list(prefix, max_keys=1000)
    except Exception as e:
        log('[list] 列对象失败(可能无 ListBucket 权限): %s' % e)
        return 1
    log('[list] 前缀 %s 共 %d 个对象' % (prefix or '(全部)', len(keys)))
    for k in sorted(keys):
        log('[list]   · %s' % k)
    return 0


def head_keys(keys):
    """只读: HEAD 探测一批 COS key 是否存在。"""
    norm = []
    for raw in (keys or []):
        k = _norm_cos_key(raw)
        if not k:
            continue
        # V10.33.6: 只传裸资产名时同时尝试桶根与 baseline 真键, 后者才是常规位置
        if is_bare_video_asset(k):
            for cand in ('media-library/baseline/' + k, k):
                if cand not in norm:
                    norm.append(cand)
        elif k not in norm:
            norm.append(k)
    if not norm:
        log('[head] 没有可探测的 key')
        return 2
    bad = 0
    for k in norm:
        try:
            exists = cos_head(k)
            log('[head] %s %s' % ('存在  ' if exists else '不存在', k))
        except Exception as e:
            bad += 1
            log('[head] 探测失败 %s -> %s' % (k, e))
    return 1 if bad else 0


def purge_keys(keys, dry=False, rebuild=True):
    """按显式 key 真删(V10.33.6): 不看队列/索引, 删前 HEAD -> DELETE -> 删后 HEAD 复核。

    存在的意义: 桶里可能有"索引里已无引用"的孤儿对象(旧 hash 视频), App 界面
    没有入口能触到它, 队列也不会包含它, 于是永远删不掉。此命令提供可复核兜底:
    只有"删前存在 -> 删后 404"才算成功; 本来就不存在记 already-absent。
    """
    norm = []
    for x in (keys or []):
        k = _norm_cos_key(x)
        if not k:
            continue
        # V10.33.6: 裸资产名(tcgv_xxx.mp4, 手机端资源库条目的 path 形态)先展开成
        # baseline 真键；桶根同名对象可能是历史遗留, 一并作为候选
        cands = ('media-library/baseline/' + k, k) if is_bare_video_asset(k) else (k,)
        for cand in cands:
            if cand not in norm:
                norm.append(cand)
    if not norm:
        log('[purge] 没有可删除的 key')
        return 2
    ok, failed = [], []
    for k in norm:
        try:
            before = cos_head(k)
        except Exception as e:
            log('[purge] %s 删前 HEAD 失败: %s' % (k, e))
            failed.append(k)
            continue
        if not before:
            log('[purge] already-absent %s (桶内已无此对象)' % k)
            ok.append(k)
            continue
        log('[purge] %s 删前存在%s' % (k, ' (dry-run, 跳过删除)' if dry else ', 执行删除'))
        if dry:
            ok.append(k)
            continue
        try:
            cos_delete(k)
        except Exception as e:
            log('[purge] %s DELETE 失败: %s' % (k, e))
            failed.append(k)
            continue
        try:
            after = cos_head(k)
        except Exception as e:
            log('[purge] %s 删后 HEAD 失败(不否决, 需人工复核): %s' % (k, e))
            ok.append(k)
            continue
        if after:
            log('[purge] %s 删除后对象仍在 —— 判定失败' % k)
            failed.append(k)
            continue
        log('[purge] OK 真删 %s (HEAD 已 404)' % k)
        ok.append(k)

    if not dry and ok:
        try:
            paths, alias = [], {}
            for k in ok:
                if k.startswith('media-library/baseline/'):
                    paths.append(k)
                    alias[k] = [os.path.basename(k)]
                elif k.startswith(('vehicle_images/', 'vehicle_videos/')):
                    paths.append(k)
            add_tombstones(paths, reason='purge-key', aliases=alias)
        except Exception as e:
            log('  [warn] 墓碑写入失败(不阻断): %s' % e)
        if rebuild:
            try:
                rebuild_indexes(False, [k for k in ok if k.startswith(('vehicle_images/', 'vehicle_videos/'))])
            except Exception as e:
                log('  [warn] 索引重建失败(不阻断): %s' % e)
    log('[purge] 完成: 成功/已不存在 %d, 失败 %d' % (len(ok), len(failed)))
    return 1 if failed else 0


def cos_e2e_selftest(feishu, data_folder, rel_map):
    """端到端自检: 在**业务前缀**上传一个临时对象, 再走 handle_item 真删并复核。

    只碰 `vehicle_images/__selftest__/` 下自己创建的对象, 不读不删任何业务媒体。
    与 cos_probe 的区别: probe 只证明"有删除权限", 这里证明**同一条业务删除链路**
    (媒体类型判定 → key 计算 → HEAD 核验 → DELETE → 再 HEAD → 结果记账)真能删掉。
    """
    ts = int(time.time())
    _TOMBSTONE_WRITE['enabled'] = False   # 自检对象不进墓碑
    key = 'vehicle_images/__selftest__/v10334-%d.jpg' % ts
    payload = b'\xff\xd8\xff\xe0' + b'0' * 128 + b'\xff\xd9'
    fails = []

    def check(name, ok, detail=''):
        log('[selftest] %s %s%s' % ('PASS' if ok else 'FAIL', name, (' — ' + str(detail)) if detail else ''))
        if not ok:
            fails.append(name)

    try:
        st, body = _cos_send('PUT', key, payload)
        check('上传测试对象', st in (200, 204), 'HTTP %s %s' % (st, _cos_code(body)))
        check('对象确实存在', cos_head(key), key)
        ok, msg = handle_item({'path': key, 'kind': 'photo'}, feishu, data_folder, rel_map, False)
        log('[selftest] handle_item 返回 ok=%s msg=%s' % (ok, msg))
        check('handle_item 判成功', ok, msg)
        check('删除后 COS 已不存在', not cos_head(key), key)
        check('结果里写明真删除', 'COS:已删除' in (msg or ''), msg)
    except Exception as e:
        check('自检执行', False, e)
    finally:
        try:
            _cos_send('DELETE', key)   # 兜底清理
        except Exception:
            pass

    # 视频专测: App 端 path 是 vehicle_videos/<车>/xxx.mp4, 但桶内真实位置是
    # media-library/baseline/xxx.mp4。这条用例证明"视频路径 → baseline 对象"能删掉。
    vname = 'tcgv_selftest_%d.mp4' % ts
    vkey = 'media-library/baseline/%s' % vname
    vpath = 'vehicle_videos/__selftest__/%s' % vname
    try:
        st, body = _cos_send('PUT', vkey, b'\x00\x00\x00\x18ftypmp42' + b'0' * 256)
        check('视频: 上传 baseline 测试对象', st in (200, 204), 'HTTP %s %s' % (st, _cos_code(body)))
        check('视频: 对象确实存在', cos_head(vkey), vkey)
        ok, msg = handle_item({'path': vpath, 'kind': 'video'}, feishu, data_folder, rel_map, False)
        log('[selftest] 视频 handle_item 返回 ok=%s msg=%s' % (ok, msg))
        check('视频: handle_item 判成功', ok, msg)
        check('视频: 删除后 baseline 对象已不存在', not cos_head(vkey), vkey)
        check('视频: 结果里写明真删除', 'COS:已删除' in (msg or ''), msg)
    except Exception as e:
        check('视频自检执行', False, e)
    finally:
        try:
            _cos_send('DELETE', vkey)
        except Exception:
            pass

    # 裸资产名专测(V10.33.6): App 资源库里视频条目的 path 就是裸名 tcgv_xxx.mp4,
    # 手机端点删除时发出来的也是裸名。这条用例证明裸名能落到 baseline 真键并真删,
    # 而不是像旧版那样去删桶根的不存在对象、404 被当成功。
    bname = 'tcgv_selftest_bare_%d.mp4' % ts
    bkey = 'media-library/baseline/%s' % bname
    try:
        st, body = _cos_send('PUT', bkey, b'\x00\x00\x00\x18ftypmp42' + b'0' * 256)
        check('裸名: 上传 baseline 测试对象', st in (200, 204), 'HTTP %s %s' % (st, _cos_code(body)))
        check('裸名: 对象确实存在', cos_head(bkey), bkey)
        ok, msg = handle_item({'path': bname, 'kind': 'video'}, feishu, data_folder, rel_map, False)
        log('[selftest] 裸名 handle_item 返回 ok=%s msg=%s' % (ok, msg))
        check('裸名: handle_item 判成功', ok, msg)
        check('裸名: 删除后 baseline 对象已不存在', not cos_head(bkey), bkey)
        check('裸名: 结果里写明真删除', 'COS:已删除' in (msg or ''), msg)

        st, body = _cos_send('PUT', bkey, b'\x00\x00\x00\x18ftypmp42' + b'1' * 256)
        check('裸名: 二次上传成功', st in (200, 204), 'HTTP %s' % st)
        check('裸名: 二次对象存在', cos_head(bkey), bkey)
        rc = purge_keys([bname], dry=False, rebuild=False)
        check('裸名: purge_keys 按裸名删掉 baseline 真键', not cos_head(bkey), 'rc=%s key=%s' % (rc, bkey))
    except Exception as e:
        check('裸名自检执行', False, e)
    finally:
        try:
            _cos_send('DELETE', bkey)
        except Exception:
            pass

    _TOMBSTONE_WRITE['enabled'] = True
    if fails:
        log('[selftest] 汇总: %d 项失败 -> %s' % (len(fails), ', '.join(fails)))
        return 1
    log('[selftest] 汇总: 照片+视频+裸资产名业务删除链路端到端通过, 临时对象已清理')
    return 0


# ---------------------------------------------------------------- GitHub
def gh_api(path, method='GET'):
    token = env('GH_TOKEN') or env('GITHUB_TOKEN')
    if not token:
        raise RuntimeError('缺少 GH_TOKEN')
    req = urllib.request.Request('https://api.github.com' + path, method=method, headers={
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
    })
    with urllib.request.urlopen(req, timeout=60) as r:
        raw = r.read().decode('utf-8')
    return json.loads(raw) if raw else {}


def release_assets():
    data = gh_api('/repos/%s/%s/releases/tags/%s' % (OWNER, REPO, RELEASE_TAG))
    return {a['name']: a for a in (data.get('assets') or [])}


_ASSETS_CACHE = {}


def cached_assets():
    """Release 资产表按次缓存: 一个队列里多条视频时不重复打 GitHub API。"""
    if not _ASSETS_CACHE:
        _ASSETS_CACHE.update(release_assets())
    return _ASSETS_CACHE


# ---------------------------------------------------------------- 映射
def load_release_map():
    p = os.path.join(ROOT, 'docs', 'media_release_map.json')
    try:
        with open(p, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return {'map': {}}


def save_release_map(data):
    p = os.path.join(ROOT, 'docs', 'media_release_map.json')
    with open(p, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
        f.write('\n')


def asset_candidates(path, rel_map):
    """视频路径 → 可能的 Release 资产名(去掉目录后的文件名查映射, 再回退原名)。"""
    name = os.path.basename(path)
    out = []
    mapped = (rel_map.get('map') or {}).get(name)
    if mapped:
        out.append(mapped)
    if name not in out:
        out.append(name)
    return out


def strip_bootstrap_asset(original, asset):
    """从 media_direct_assets.js 的 MEDIA_DIRECT_ASSETS 中移除一条直链映射(V10.35.33 外置)。"""
    p = os.path.join(ROOT, 'media_direct_assets.js')
    try:
        with open(p, 'r', encoding='utf-8') as f:
            lines = f.readlines()
    except Exception:
        return False
    pat = re.compile(r"^\s*'%s'\s*:\s*'%s'\s*,?\s*$" % (re.escape(original), re.escape(asset)))
    kept = [ln for ln in lines if not pat.match(ln.rstrip('\n'))]
    if len(kept) == len(lines):
        return False
    with open(p, 'w', encoding='utf-8') as f:
        f.writelines(kept)
    return True


# ---------------------------------------------------------------- 单项处理
def kind_of(path, hint=''):
    """判定媒体类型: 以路径前缀为准, 手机端传错的 kind 不能决定删哪个 key。

    V10.33.4: 旧版直接用 item.kind, 一旦 App 端把视频记成 photo,
    COS 就会按 vehicle_videos/... 去找对象(不存在), 视频对象永远删不掉。
    """
    p = (path or '').lower()
    if p.startswith('vehicle_videos/'):
        return 'video'
    if p.startswith('vehicle_images/'):
        return 'photo'
    if p.endswith(('.mp4', '.mov', '.m4v', '.webm')):
        return 'video'
    return hint or 'photo'


def handle_item(item, feishu, data_folder, rel_map, dry):
    """清理一个路径; 返回 (ok, message)。dry=True 只打印计划。"""
    path = item.get('path') or ''
    kind = kind_of(path, item.get('kind'))
    name = os.path.basename(path)
    notes = []
    gh_err = ''

    # V10.33.6: 资源库视频条目的 path 是裸资产名(tcgv_xxx.mp4) 或 baseline 完整键,
    #   旧版一律判"非法路径"直接返回失败 —— 手机端点了删除, 后台连删都不删。
    # V10.34.2: 白名单判定收敛到 is_allowed_path(), 便于单测直接断言行为。
    if not is_allowed_path(path):
        return False, ('非法路径(只允许 vehicle_images/ vehicle_videos/ '
                       'media-library/baseline/ 或裸视频资产名): %s') % path

    # 1) COS —— 先算全候选 key, 再逐个"删前存在 / 删后不存在"双向核验
    if dry:
        log('    [dry] COS 候选 %s' % ', '.join(cos_keys_for(path, kind, rel_map, allow_list=False)))
    else:
        deleted, absent = [], []
        for key in cos_keys_for(path, kind, rel_map):
            try:
                existed = cos_head(key)
            except Exception as e:
                # 无法确认就不要记成功: 留在队列里重试, 避免又一次"假删除"
                return False, 'COS 校验失败(未确认删除): %s' % e
            if not existed:
                absent.append(key)
                continue
            try:
                cos_delete(key)
            except Exception as e:
                return False, 'COS 删除失败: %s' % e
            try:
                still = cos_head(key)
            except Exception as e:
                return False, 'COS 删除后无法确认: %s' % e
            if still:
                return False, 'COS 删除后对象仍存在: %s' % key
            deleted.append(key)
        if deleted:
            notes.append('COS:已删除(' + ', '.join(deleted) + ')')
            log('    COS 真删除 %d 个对象' % len(deleted))
        if absent:
            notes.append('COS:本就不存在(' + ', '.join(absent) + ')')

    # 2) 飞书云盘
    # V10.35.20 需求1【关键】: 飞书副本删除必须是"非致命"步骤。
    # 真实事故: vehicle_videos/零跑Leapmotor-B10/零跑零跑_零跑B10.mp4 的 COS 对象已真删,
    #   但飞书 DELETE 返回 HTTP 403 Forbidden(应用对该文件无管理权限), 旧实现无 try/except,
    #   异常直接冒泡 → 整条 item 被判 error → 每 15 分钟重试一次、每次都在同一步 403,
    #   于是队列永久挂 1 项, App 同步自检一直显示「云端待清理删除队列 · 1 项排队」。
    # 语义修正: COS 是媒体主源, 飞书只是备份副本; 副本删不掉只登记残余, 不能否决主删除。
    parts = path.split('/')
    feishu_residual = ''
    if len(parts) >= 3:
        top, folder = parts[0], parts[1]
        sub_name = '/'.join(parts[2:])
        if dry:
            log('    [dry] 飞书 DELETE %s/%s/%s' % (top, folder, sub_name))
        else:
            try:
                top_f = feishu.child(data_folder, top, 'folder')
                car_f = feishu.child(top_f['token'], folder, 'folder') if top_f else None
                f = feishu.child(car_f['token'], sub_name, 'file') if car_f else None
                if f:
                    feishu.delete(f['token'])
                    notes.append('飞书:已删除')
                else:
                    notes.append('飞书:已不存在')
            except Exception as e:
                feishu_residual = str(e)
                notes.append('飞书副本:未删除(%s), 已登记待运维' % feishu_residual)
                log('    [warn] 飞书副本清理失败(不阻断删除, 不入重试): %s' % feishu_residual)
                item['_feishuResidual'] = feishu_residual

    # 3) GitHub
    if kind == 'video':
        if dry:
            log('    [dry] 删除 Release 资产 %s' % name)
        else:
            try:
                assets = cached_assets()
                # 记录 Release 资产名(tcgv_xxx.mp4), 供墓碑在展示层精确判死
                dead_assets = [name]
                mapped = (rel_map.get('map') or {}).get(name)
                if mapped and mapped != name:
                    dead_assets.append(mapped)
                item['_deadAssets'] = sorted(set(dead_assets))
                originals = [k for k, v in (rel_map.get('map') or {}).items() if v == name]
                hit = assets.get(name)
                if not hit:
                    for orig in originals or [name]:
                        hit = assets.get(orig)
                        if hit:
                            break
                if hit:
                    gh_api('/repos/%s/%s/releases/assets/%s' % (OWNER, REPO, hit['id']), 'DELETE')
                    notes.append('GitHub:资产已删除')
                else:
                    notes.append('GitHub:资产不存在')
                # 清掉直链映射, 避免前端继续指向已删资产
                rel_map['map'] = {k: v for k, v in (rel_map.get('map') or {}).items() if v != name}
                for orig in originals:
                    strip_bootstrap_asset(orig, name)
                notes.append('映射已清理')
            except Exception as e:
                # V10.33.5【关键】: COS/飞书已删成功时, GitHub 清理失败不能否决整条删除。
                # 旧实现 return False 会让一条"COS 已真删"的记录被打成 error 反复重试,
                # 现场看到的就是"COS 删不掉"; 这里降级为可重试的附注, 由墓碑防止展示层复活。
                gh_err = str(e)
                notes.append('GitHub:清理失败(%s), 待重试' % gh_err)
                log('    [warn] GitHub 资产清理失败(不阻断删除): %s' % gh_err)
    else:
        if dry:
            log('    [dry] git rm %s' % path)
        else:
            r = subprocess.run(['git', 'rm', '--ignore-unmatch', '-q', path], cwd=ROOT)
            if r.returncode != 0:
                gh_err = 'git rm exit %s' % r.returncode
                notes.append('GitHub:清理失败(%s), 待重试' % gh_err)
                log('    [warn] git rm 失败(不阻断删除): %s' % gh_err)
            else:
                notes.append('GitHub:照片已删除')

    msg = '; '.join(notes) or '已处理'
    if gh_err:
        msg += ' || ghRetry=1'
    return True, msg


def rebuild_indexes(dry, deleted_paths=None):
    """删除落地后收敛三处索引: 车型镜像引用 → vehicles_data.js → media_library → manifest。

    V10.33.3 三方打通: 此前只重建 media_library/manifest, 车型镜像
    (web-data/vehicle_sync_data.json) 里的 photoPaths/videoPaths 仍留着刚删掉的路径,
    于是每次硬删都在车型数据里留一条死引用, 现场看到"删了还显示空图/新设备 404",
    巡检 C7 的"真缺失"也只增不减。prune 是幂等的窄操作, 失败不阻断删除主流程。
    """
    if dry:
        log('  [dry] 跳过索引重建')
        return
    deleted = [p for p in (deleted_paths or []) if p]
    if deleted:
        try:
            r = subprocess.run(['node', 'scripts/prune_vehicle_media_refs.js', '--paths'] + deleted, cwd=ROOT)
            if r.returncode != 0:
                log('  [warn] 车型镜像死引用清理失败(exit %s), 不阻断删除流程' % r.returncode)
        except Exception as e:
            log('  [warn] 车型镜像死引用清理异常: %s' % e)
    for cmd, label in (
        (['node', 'scripts/gen_vehicles_data.js'], 'vehicles_data.js(车型镜像反写)'),
        (['node', 'scripts/gen_media_library.js'], 'media_library.json'),
        (['node', 'scripts/gen_media_mapping.js'], 'mapping/manifest'),
    ):
        r = subprocess.run(cmd, cwd=ROOT)
        if r.returncode != 0:
            raise RuntimeError('重建 %s 失败(exit %s)' % (label, r.returncode))
        log('  重建 %s 完成' % label)


def enqueue_paths(feishu, data_folder_token, paths, dry):
    """把待删路径写进飞书清理队列(与 App 写同一个文件), 供运维验证/补删使用。"""
    now = int(time.time() * 1000)
    items = []
    for p in paths:
        p = (p or '').strip().lstrip('/')
        if not p:
            continue
        # V10.33.6: 资源库视频的 path 是裸资产名/ baseline 键, 旧白名单会把它们挡在队列外
        if not (p.startswith(('vehicle_images/', 'vehicle_videos/', 'media-library/baseline/'))
                or is_bare_video_asset(p)):
            raise RuntimeError('路径不在媒体目录白名单内: %s' % p)
        items.append({'path': p, 'kind': kind_of(p, None),
                      'owners': [], 'at': now, 'status': 'pending', 'tries': 0, 'source': 'cli'})
    if not items:
        raise RuntimeError('没有可入队的路径')
    state = {'schemaVersion': 1, 'updatedAt': now, 'items': []}
    old = feishu.child(data_folder_token, QUEUE_NAME, 'file')
    if old:
        try:
            state = json.loads(feishu.download(old['token']).decode('utf-8'))
        except Exception as e:
            log('[enqueue] 现有队列无法解析, 将新建: %s' % e)
    by_path = {it.get('path'): it for it in (state.get('items') or []) if it.get('path')}
    for it in items:
        # 与 App 一致: 同路径覆盖并重置为 pending
        by_path[it['path']] = it
    state['items'] = list(by_path.values())
    state['updatedAt'] = now
    log('[enqueue] 入队 %d 条, 队列共 %d 条: %s'
        % (len(items), len(by_path), ', '.join(it['path'] for it in items)))
    if dry:
        log('[enqueue] [dry] 不写回')
        return
    if old:
        feishu.delete(old['token'])
    feishu.upload(data_folder_token, QUEUE_NAME,
                  json.dumps(state, ensure_ascii=False, indent=2).encode('utf-8'))
    log('[enqueue] 已写回 %s' % QUEUE_NAME)


def recheck_done_items(items, rel_map, limit=80, cooldown_ms=24 * 3600 * 1000):
    """复核历史 done 项: COS 对象仍存在就重置为 pending, 本轮重删。

    V10.33.4: 上一版 App 写完本地队列就把进度条标成功, 队列里的 done 未必真删过;
    老 done 永远不会再被消费, 于是"点了彻底删除、COS 里还在"可以一直存在。
    这一步把历史假成功捞回来, 用 HEAD 结果作为唯一事实来源。
    节流: 每项 24 小时内只复核一次, 单轮最多复核 limit 项, 避免每 15 分钟打满 COS API。
    返回 (revived, touched): revived 为本轮需要重删的项; touched 为 path→复核时间, 需写回队列。
    """
    revived = []
    touched = {}
    now = int(time.time() * 1000)
    checked = 0
    for it in items:
        if it.get('status') != 'done':
            continue
        if checked >= limit:
            break
        last = int(it.get('recheckAt') or 0)
        if last and now - last < cooldown_ms:
            continue
        path = it.get('path') or ''
        if not path:
            continue
        kind = kind_of(path, it.get('kind'))
        try:
            alive = [k for k in cos_keys_for(path, kind, rel_map) if cos_head(k)]
        except Exception as e:
            log('  [recheck] %s 跳过(COS 不可用): %s' % (path, e))
            continue
        checked += 1
        it['recheckAt'] = now
        touched[path] = now
        if alive:
            it['status'] = 'pending'
            it['tries'] = 0
            it['result'] = 'recheck: 对象仍存在, 重新入队 (%s)' % ', '.join(alive)
            revived.append(it)
            log('  [recheck] 复活 %s ← %s' % (path, ', '.join(alive)))
    return revived, touched


SYNC_SUB_NAME = '同步数据'
VEHICLE_SYNC_FILE = 'vehicle_sync_data.json'
NOTICE_FILE = 'data_update_notice.json'


def _iso_strictly_newer(old_iso):
    """生成严格大于 old_iso 的 ISO8601 UTC 时间串(毫秒精度)。

    V10.33.4【云端同步真打通】: 组员端只认 timestamp 递增
    (js/05-sync.js 判断 cloudTs > localSyncTs 才亮红点/拉取)。
    若 CI 回写车型数据却沿用云端旧 timestamp, 组员端永远认为"没有新数据",
    现场表现就是"云端同步没打通"。设备时钟回拨时也保证比旧值大 1 毫秒。
    """
    now = datetime.now(timezone.utc)
    old = _parse_iso_ms(old_iso)
    if old is not None and now <= old:
        now = old + timedelta(milliseconds=1)
    return now.strftime('%Y-%m-%dT%H:%M:%S.') + '%03dZ' % (now.microsecond // 1000)


def _parse_iso_ms(value):
    """尽力解析 ISO8601(支持 Z / +08:00 / 无毫秒), 失败返回 None。"""
    if not value:
        return None
    txt = str(value).strip()
    if txt.endswith('Z'):
        txt = txt[:-1] + '+0000'
    else:
        txt = re.sub(r'([+-]\d{2}):(\d{2})$', r'\1\2', txt)
    for fmt in ('%Y-%m-%dT%H:%M:%S.%f%z', '%Y-%m-%dT%H:%M:%S%z',
                '%Y-%m-%dT%H:%M:%S.%f', '%Y-%m-%dT%H:%M:%S'):
        try:
            dt = datetime.strptime(txt, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
        except Exception:
            continue
    return None


def write_update_notice(feishu, sub_token, payload, media_at):
    """写 data_update_notice.json —— 组员端 60 秒轮询的轻量感知通道。

    V10.33.4: 后台改了云端车型数据却不写通知, 组员端既不会亮红点也不会来拉,
    数据"改了等于没改"。这里与 App 上传保持同一结构, 并带上 mediaAt 让组员
    知道资源库有增删。
    """
    notice = {
        'type': 'data_update_notice',
        'version': payload.get('version') or '',
        'timestamp': payload.get('timestamp'),
        'vehicleCount': payload.get('vehicleCount') or len(payload.get('vehicles') or []),
        'uploadedBy': payload.get('uploadedBy') or '媒体清理(自动)',
        'photoCount': 0,
        'videoCount': 0,
        'mediaAt': int(media_at or 0),
    }
    try:
        old = feishu.child(sub_token, NOTICE_FILE, 'file')
        if old:
            feishu.delete(old['token'])
        feishu.upload(sub_token, NOTICE_FILE, json.dumps(notice, ensure_ascii=False).encode('utf-8'))
        log('  [sync] 已写更新通知(组员端可感知) ts=%s mediaAt=%s' % (notice['timestamp'], notice['mediaAt']))
        return True
    except Exception as e:
        log('  [warn] 更新通知写入失败(组员靠全量比对仍可发现): %s' % e)
        return False



def _now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


TOMBSTONE_FILE = 'docs/media_tombstones.json'
_TOMBSTONE_WRITE = {'enabled': True}


def load_tombstones():
    """读取删除墓碑(已彻底删除的媒体路径)。展示层据此过滤, 防止 GH/COS 清理滞后导致"删了还在"。"""
    try:
        with open(os.path.join(ROOT, TOMBSTONE_FILE), 'r', encoding='utf-8') as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {'schemaVersion': 1, 'paths': []}
    except Exception:
        return {'schemaVersion': 1, 'paths': [], 'items': []}


def add_tombstones(paths, reason='queue-ok', aliases=None):
    """把已真删(COS 关键步骤成功)的路径写进墓碑。aliases: path -> [Release 资产名]。幂等。"""
    if not _TOMBSTONE_WRITE['enabled']:
        return 0
    aliases = aliases or {}
    paths = [p for p in (paths or []) if p]
    if not paths:
        return 0
    data = load_tombstones()
    known = set(data.get('paths') or [])
    items = [it for it in (data.get('items') or []) if isinstance(it, dict)]
    now = _now_iso()
    added = 0
    for p in paths:
        if p in known:
            continue
        known.add(p)
        rec = {'path': p, 'at': now, 'reason': reason}
        al = [a for a in (aliases.get(p) or []) if a and a != os.path.basename(p)]
        if al:
            rec['assets'] = al
        items.append(rec)
        added += 1
    if not added:
        return 0
    data['schemaVersion'] = 1
    data['updatedAt'] = now
    data['paths'] = sorted(known)
    data['items'] = items
    os.makedirs(os.path.dirname(os.path.join(ROOT, TOMBSTONE_FILE)), exist_ok=True)
    with open(os.path.join(ROOT, TOMBSTONE_FILE), 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    log('  [tombstone] 新增 %d 条删除墓碑' % added)
    return added


def prune_payload_paths(payload, dead_paths):
    """在车型 payload 里摘掉死引用(按车辆 id 对齐 photoPaths/photoSections/photoLabels/videoPaths)。

    只动这 4 个字段, 其他字段(名称/步骤/备注/时间戳)一律保持原值, 避免 CI 覆盖
    App 端刚保存的其它修改。返回改动车辆数。
    """
    dead = set(p for p in (dead_paths or []) if p)
    if not dead:
        return 0
    changed = 0
    for v in (payload.get('vehicles') or []):
        paths = list(v.get('photoPaths') or []) + list(v.get('videoPaths') or [])
        if not any(p in dead for p in paths):
            continue
        if v.get('photoPaths'):
            old = v['photoPaths']
            idx = [i for i, p in enumerate(old) if p not in dead]
            if len(idx) != len(old):
                v['photoPaths'] = [old[i] for i in idx]
                for f in ('photoSections', 'photoLabels'):
                    arr = v.get(f)
                    if isinstance(arr, list):
                        v[f] = [arr[i] if i < len(arr) else '' for i in idx]
        if v.get('videoPaths'):
            v['videoPaths'] = [p for p in v['videoPaths'] if p not in dead]
        changed += 1
    return changed


def sync_vehicle_backup(feishu, data_folder_token, deleted_paths, dry):
    """把删除结果回写云端车型数据(飞书 APP数据备份/同步数据/vehicle_sync_data.json)。

    V10.33.4【云端同步真打通】: 之前 CI 只改仓库 web-data/vehicle_sync_data.json 并提交,
    但 App 拉取的是飞书「同步数据」子文件夹里的同名文件 —— 云端 payload 仍是旧的,
    所以组长删完媒体后, 换机/重装/组员刷新又把引用拉回来, 现场就是"没打通"。
    这里按车辆 id 做字段级合并(只摘死引用), 写回同一真源, 并清掉根目录历史副本。
    """
    if dry or not deleted_paths:
        return 0
    sub = feishu.child(data_folder_token, SYNC_SUB_NAME, 'folder')
    if not sub:
        tok = feishu.create_folder(data_folder_token, SYNC_SUB_NAME)
        sub = {'token': tok}
    sub_token = sub.get('token') if isinstance(sub, dict) else sub

    # 1) 本地干净版本(已由 prune_vehicle_media_refs.js 清理)
    try:
        with open(os.path.join(ROOT, 'web-data', VEHICLE_SYNC_FILE), 'r', encoding='utf-8') as f:
            local = json.load(f)
    except Exception as e:
        log('  [warn] 本地车型镜像不可读, 跳过云端回写: %s' % e)
        return 0

    # 2) 云端当前版本
    f = feishu.child(sub_token, VEHICLE_SYNC_FILE, 'file')
    cloud = None
    if f:
        try:
            cloud = json.loads(feishu.download(f['token']).decode('utf-8'))
        except Exception as e:
            log('  [warn] 云端车型数据下载失败, 本轮不回写(留待下轮): %s' % e)
            return 0

    if cloud is None:
        # 云端还没有真源(首次), 直接把本地干净版本推上去
        payload = local
        changed = 1
    else:
        lv = {v.get('id'): v for v in (local.get('vehicles') or []) if v.get('id')}
        dead = set(deleted_paths)
        changed = 0
        for cv in (cloud.get('vehicles') or []):
            paths = list(cv.get('photoPaths') or []) + list(cv.get('videoPaths') or [])
            if not any(p in dead for p in paths):
                continue
            ref = lv.get(cv.get('id'))
            if not ref:
                continue      # 云端有、本地没有的车(组员新增)交给下面兜底清理
            for k in ('photoPaths', 'photoSections', 'photoLabels', 'videoPaths'):
                if k in ref:
                    cv[k] = ref[k]
            changed += 1
        # 兜底: 本地镜像里找不到的车辆, 直接按字段级摘死引用
        changed += prune_payload_paths(cloud, dead)
        payload = cloud

    if not changed:
        log('  [sync] 云端车型数据已无死引用, 无需回写')
        return 0

    # V10.33.4【关键】: 必须刷新 timestamp 才会被组员端判定为"有新数据"
    payload['timestamp'] = _iso_strictly_newer((cloud or {}).get('timestamp'))
    payload['uploadedBy'] = '媒体清理(自动)'
    payload['vehicleCount'] = len(payload.get('vehicles') or [])
    raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    # 3) 旧档留一份备份, 再删同名后上传(飞书 upload_all 同名会产生副本)
    old = feishu.child(sub_token, VEHICLE_SYNC_FILE, 'file')
    if old:
        try:
            prev = feishu.download(old['token'])
            bak = feishu.child(sub_token, VEHICLE_SYNC_FILE + '.bak', 'file')
            if bak:
                feishu.delete(bak['token'])
            feishu.upload(sub_token, VEHICLE_SYNC_FILE + '.bak', prev)
        except Exception as e:
            log('  [warn] 云端旧档备份失败(不阻断回写): %s' % e)
        feishu.delete(old['token'])
    feishu.upload(sub_token, VEHICLE_SYNC_FILE, raw)
    # 4) 清掉根目录历史副本, 避免 App 回退读到旧档
    root_old = feishu.child(data_folder_token, VEHICLE_SYNC_FILE, 'file')
    if root_old:
        try:
            feishu.delete(root_old['token'])
            log('  [sync] 已清理数据区根目录历史副本')
        except Exception as e:
            log('  [warn] 根目录历史副本清理失败: %s' % e)
    log('  [sync] 云端车型数据已回写(同步数据/%s, 改动 %d 台车)' % (VEHICLE_SYNC_FILE, changed))
    # 媒体台账时间取索引里最新时间, 让组员端知道要拉媒体; 退化为当前时间
    media_at = int(time.time() * 1000)
    try:
        with open(os.path.join(ROOT, 'web-data', 'media_library.json'), 'r', encoding='utf-8') as mf:
            ml = json.load(mf)
        for k in ('updatedAt', 'timestamp', 'generatedAt'):
            if ml.get(k):
                media_at = int(ml.get(k)) if not isinstance(ml.get(k), str) else media_at
                break
    except Exception:
        pass
    write_update_notice(feishu, sub_token, payload, media_at)
    return changed


def write_queue_back(feishu, data_folder_token, queue, results=None, touched=None):
    """回写删除队列: 以 path 为键只更新状态/结果/复核时间, 保留 App 期间新排的请求。

    回写前重新下载一次云端队列, 避免覆盖别的设备刚提交的 pending(V10.33.x 老坑)。
    """
    try:
        cur = json.loads(feishu.download(
            feishu.child(data_folder_token, QUEUE_NAME, 'file')['token']).decode('utf-8'))
    except Exception:
        cur = queue
    by_path = {it.get('path'): it for it in (cur.get('items') or []) if it.get('path')}
    for p, (ok, msg) in (results or {}).items():
        if p in by_path:
            by_path[p].update({
                'status': 'done' if ok else 'error',
                'tries': int(by_path[p].get('tries') or 0) + 1,
                'processedAt': int(time.time() * 1000),
                'result': msg,
            })
    for p, at in (touched or {}).items():
        if p in by_path and not (results and p in results):
            by_path[p]['recheckAt'] = at
    cur['updatedAt'] = int(time.time() * 1000)
    cur['items'] = list(by_path.values())
    old = feishu.child(data_folder_token, QUEUE_NAME, 'file')
    if old:
        feishu.delete(old['token'])
    feishu.upload(data_folder_token, QUEUE_NAME,
                  json.dumps(cur, ensure_ascii=False).encode('utf-8'))
    log('[queue] 已回写队列状态')


# ---------------------------------------------------------------- 主流程
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true', help='只打印计划, 不删不改不写回')
    ap.add_argument('--max-items', type=int, default=30, help='单次最多处理条数(默认 30)')
    ap.add_argument('--probe', action='store_true', help='只自检 COS 凭据连通性, 不读队列不删文件')
    ap.add_argument('--enqueue', nargs='+', metavar='PATH',
                    help='先把路径写进飞书清理队列再消费(与 App 写同一文件)')
    ap.add_argument('--head-key', nargs='+', metavar='KEY',
                    help='只读: HEAD 探测这些 COS key 是否存在(可传完整 URL)')
    ap.add_argument('--purge-key', nargs='+', metavar='KEY',
                    help='按显式 COS key 真删: 删前 HEAD -> DELETE -> 删后 HEAD 复核')
    ap.add_argument('--list-keys', metavar='PREFIX',
                    help='只读: 列出桶内该前缀下所有 key')
    ap.add_argument('--no-rebuild', action='store_true',
                    help='purge 后不重建索引(仅应急)')
    ap.add_argument('--audit-keys', action='store_true',
                    help='只读诊断: 桶内 key 分布 + 队列每条 path 的可删 key 命中情况')
    ap.add_argument('--selftest-e2e', action='store_true',
                    help='端到端自检: 业务前缀写入临时对象→走 handle_item 真删→HEAD 复核(不碰业务媒体)')
    ap.add_argument('--recheck-done', action='store_true',
                    help='复核历史 done 项: COS 对象仍在则重置 pending 重新删除(捞回历史假成功)')
    args = ap.parse_args()
    dry = args.dry_run

    if args.probe:
        return cos_probe()
    if args.head_key:
        return head_keys(args.head_key)
    if args.list_keys:
        return list_keys(args.list_keys)
    if args.purge_key:
        return purge_keys(args.purge_key, dry, rebuild=not args.no_rebuild)

    feishu = Feishu()
    if not feishu.ready():
        log('[queue] 缺少飞书凭据(FEISHU_APP_ID/SECRET/FOLDER_TOKEN), 无法读取删除队列')
        return 1
    feishu.auth()
    data_folder = feishu.child(feishu.root, DATA_FOLDER_NAME, 'folder')
    if not data_folder:
        log('[queue] 未找到「%s」目录, 无事可做' % DATA_FOLDER_NAME)
        return 0
    if args.audit_keys:
        return audit_keys(feishu, data_folder['token'], load_release_map())
    if args.selftest_e2e:
        return cos_e2e_selftest(feishu, data_folder['token'], load_release_map())
    if args.enqueue:
        enqueue_paths(feishu, data_folder['token'], args.enqueue, dry)
        # 只入队: 消费需要 COS/GitHub 凭据, 由后续步骤(或下一轮定时任务)负责
        return 0
    qf = feishu.child(data_folder['token'], QUEUE_NAME, 'file')
    if not qf:
        log('[queue] 没有 %s, 无事可做' % QUEUE_NAME)
        return 0
    try:
        queue = json.loads(feishu.download(qf['token']).decode('utf-8'))
    except Exception as e:
        log('[queue] 队列解析失败: %s' % e)
        return 1
    items = queue.get('items') or []
    touched = {}
    if args.recheck_done and not dry:
        # V10.33.4: 先复核历史 done, 把"COS 里还在"的旧成功项拉回 pending
        revived, touched = recheck_done_items(items, load_release_map())
        log('[recheck] 历史 done 复核完成: 复活 %d 条, 复核 %d 条' % (len(revived), len(touched)))
    pending = [it for it in items if it.get('path') and it.get('status') != 'done']
    log('[queue] 共 %d 条, 待处理 %d 条' % (len(items), len(pending)))
    if not pending:
        if touched and not dry:
            try:
                write_queue_back(feishu, data_folder['token'], queue, None, touched)
            except Exception as e:
                log('  [warn] 复核时间回写失败(不阻断): %s' % e)
        return 0

    rel_map = load_release_map()
    rel_before = json.dumps(rel_map, ensure_ascii=False, sort_keys=True)
    results = {}
    for it in pending[:max(1, args.max_items)]:
        path = it['path']
        log('  → %s' % path)
        try:
            ok, msg = handle_item(it, feishu, data_folder['token'], rel_map, dry)
        except Exception as e:
            ok, msg = False, str(e)
        it['status'] = 'done' if ok else 'error'
        it['tries'] = int(it.get('tries') or 0) + 1
        it['processedAt'] = int(time.time() * 1000)
        it['result'] = msg
        results[path] = (ok, msg)
        log('    %s %s' % ('OK' if ok else 'FAIL', msg))

    if not dry:
        # V10.33.5: COS 真删成功的路径立刻写墓碑 —— 即使 GitHub Release/仓库清理失败,
        # 展示层(gen_media_library/gen_media_mapping)也会把它过滤掉, 不再"删了还在"。
        try:
            ok_paths = [p for p, (ok, _msg) in results.items() if ok]
            alias_map = {}
            for _it in items or []:
                if _it.get('path') in ok_paths and _it.get('_deadAssets'):
                    alias_map[_it['path']] = _it['_deadAssets']
            add_tombstones(ok_paths, aliases=alias_map)
        except Exception as e:
            log('  [warn] 墓碑写入失败(不阻断删除): %s' % e)
        # 只把"真正删除成功"的路径交给清理逻辑, 失败项保留引用(下次重试仍需定位)
        rebuild_indexes(dry, [p for p, (ok, _msg) in results.items() if ok])
        if json.dumps(rel_map, ensure_ascii=False, sort_keys=True) != rel_before:
            save_release_map(rel_map)
        # V10.33.4: 把删除结果写回飞书「同步数据/vehicle_sync_data.json」真源,
        # 否则 App 下次拉取仍是旧 payload, 媒体会"复活", 云端等于没打通
        try:
            sync_vehicle_backup(feishu, data_folder['token'],
                                [p for p, (ok, _msg) in results.items() if ok], dry)
        except Exception as e:
            log('  [warn] 云端车型数据回写失败(不阻断删除, 下轮补): %s' % e)
        # 回写前重新拉一次, 避免覆盖 App 期间新排的请求(以 path 为键只更新状态)
        try:
            write_queue_back(feishu, data_folder['token'], queue, results, touched)
        except Exception as e:
            log('  [warn] 队列状态回写失败(下轮会重试): %s' % e)

    failed = [p for p, (ok, _) in results.items() if not ok]
    log('[queue] 完成: 成功 %d, 失败 %d' % (len(results) - len(failed), len(failed)))
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
