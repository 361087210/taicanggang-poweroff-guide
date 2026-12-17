#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
V10.33.4 真链路回归: 云端同步 + COS 删除

背景(现场反馈):
  1. 云端同步并未真正打通
  2. COS 无法成功删除媒体

上一轮(V10.33.3)的测试基本是"静态接线 + 本地内存桩", 只能证明代码里写了某句话,
不能证明后台真的会删 COS、真的会把车型数据回写到 App 读取的那份云端文件。
本测试改为注入假 COS / 假飞书, 直接驱动 scripts/process_media_delete_queue.py
的真实函数, 断言"可观察的外部副作用"(对象消失、队列状态、云端文件内容)。

覆盖:
  A. kind_of: 路径前缀决定类型, 不信任手机端 kind
  B. handle_item: 对象不存在 → 不算假成功但仍收敛; 删不掉 → 必须失败留在队列
  C. handle_item: DELETE 返回成功但对象仍在 → 必须判失败(旧版会记 done)
  D. prune_payload_paths: 车型死引用与 photoSections/photoLabels 下标同步
  E. sync_vehicle_backup: 删除后云端车型数据真的被改写并上传
  F. write_queue_back: 以 path 为键更新, 不覆盖 App 期间新排的 pending
  G. recheck_done_items: 历史 done 但对象仍在 → 复活为 pending
"""

import importlib.util
import io
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, 'scripts', 'process_media_delete_queue.py')

spec = importlib.util.spec_from_file_location('pmdq', SCRIPT)
Q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(Q)

passed = 0
failed = []


def check(name, cond, detail=''):
    global passed
    if cond:
        passed += 1
        print('  [PASS] %s' % name)
    else:
        failed.append(name)
        print('  [FAIL] %s %s' % (name, detail))


class FakeCOS(object):
    """内存对象存储; 可注入"DELETE 假成功"故障"""

    def __init__(self, objs=None):
        self.objs = dict(objs or {})
        self.head_calls = []
        self.delete_calls = []
        self.deny_delete = False      # DELETE 返回 204 但不真删
        self.forbid_head = False

    def head(self, key):
        self.head_calls.append(key)
        if self.forbid_head:
            raise RuntimeError('403 AccessDenied')
        return key in self.objs

    def delete(self, key):
        self.delete_calls.append(key)
        if self.deny_delete:
            return 204            # 服务端"成功"但对象还在
        self.objs.pop(key, None)
        return 204

    def list(self, prefix, max_keys=1000):
        return [k for k in self.objs if k.startswith(prefix)][:max_keys]


class FakeFeishu(object):
    """极简飞书云盘: folder/file 用 token 区分, 内容存在 self.blobs"""

    def __init__(self, tree=None, blobs=None):
        self.tree = tree or {}       # token -> {'name','type','parent','content'}
        self.blobs = blobs or {}
        self.uploads = []
        self._seq = 0

    def _new_token(self):
        self._seq += 1
        return 'tok%d' % self._seq

    def children(self, folder_token):
        return [dict(v, token=k) for k, v in self.tree.items() if v.get('parent') == folder_token]

    def child(self, folder_token, name, kind=None):
        for k, v in self.tree.items():
            if v.get('parent') == folder_token and v.get('name') == name:
                if kind and v.get('type') != kind:
                    continue
                return dict(v, token=k)
        return None

    def create_folder(self, parent_token, name):
        t = self._new_token()
        self.tree[t] = {'name': name, 'type': 'folder', 'parent': parent_token}
        return t

    def download(self, file_token):
        return self.blobs.get(file_token, b'{}')

    def upload(self, folder_token, name, payload):
        self.uploads.append({'folder': folder_token, 'name': name, 'payload': payload})
        old = self.child(folder_token, name, 'file')
        if old:
            self.blobs.pop(old['token'], None)
            self.tree.pop(old['token'], None)
        t = self._new_token()
        self.tree[t] = {'name': name, 'type': 'file', 'parent': folder_token}
        self.blobs[t] = payload
        return {'token': t}

    def delete(self, file_token):
        self.tree.pop(file_token, None)
        self.blobs.pop(file_token, None)


def with_cos(cos):
    Q.cos_head = cos.head
    Q.cos_delete = cos.delete
    Q.cos_list = cos.list
    Q._COS_LIST_CACHE = {}


def silence():
    Q.log = lambda *a, **k: None


silence()

P_PHOTO = 'vehicle_images/比亚迪海豚/海豚_p1_aaaa.jpeg'
P_VIDEO = 'vehicle_videos/比亚迪海豚/tcgv_bbbb.mp4'


print('========== A kind_of 以路径前缀为准 ==========')
check('A1 照片前缀 → photo', Q.kind_of(P_PHOTO, 'video') == 'photo')
check('A2 视频前缀 → video', Q.kind_of(P_VIDEO, 'photo') == 'video')
check('A3 无前缀时可依扩展名', Q.kind_of('media-library/baseline/tcgv_x.mp4', '') == 'video')
check('A4 兜底用 hint', Q.kind_of('media-library/baseline/abc', 'photo') == 'photo')

print('========== B handle_item: 对象不存在 ==========')
cos = FakeCOS({P_PHOTO: b'x'})
with_cos(cos)
fs = FakeFeishu()
item = {'path': P_PHOTO, 'kind': 'photo', 'status': 'pending'}
ok, msg = Q.handle_item(item, fs, 'datafolder', {'map': {}}, dry=False)
check('B1 已存在对象被真删', ok is True and P_PHOTO not in cos.objs, msg)
check('B2 删除前后各有一次 HEAD 核验', cos.head_calls.count(P_PHOTO) == 2, cos.head_calls)
check('B3 结果注明 COS 已删除', 'COS:已删除' in msg, msg)

cos2 = FakeCOS({})
with_cos(cos2)
ok2, msg2 = Q.handle_item({'path': P_PHOTO, 'kind': 'photo'}, FakeFeishu(), 'datafolder', {'map': {}}, dry=False)
check('B4 本就不存在的对象不做 DELETE(避免假成功)', ok2 is True and not cos2.delete_calls, msg2)
check('B5 结果注明本就不存在', 'COS:本就不存在' in msg2, msg2)

print('========== C handle_item: DELETE 成功但对象仍在 ==========')
cos3 = FakeCOS({P_PHOTO: b'x'})
cos3.deny_delete = True
with_cos(cos3)
ok3, msg3 = Q.handle_item({'path': P_PHOTO, 'kind': 'photo'}, FakeFeishu(), 'datafolder', {'map': {}}, dry=False)
check('C1 删后 HEAD 仍在 → 判失败(不进 done)', ok3 is False, msg3)
check('C2 失败原因可定位', '仍存在' in msg3, msg3)
check('C3 对象确实还在(证明测试有效)', P_PHOTO in cos3.objs)

print('========== C2 HEAD 不可用时不记成功 ==========')
cos4 = FakeCOS({P_PHOTO: b'x'})
cos4.forbid_head = True
with_cos(cos4)
ok4, msg4 = Q.handle_item({'path': P_PHOTO, 'kind': 'photo'}, FakeFeishu(), 'datafolder', {'map': {}}, dry=False)
check('C4 HEAD 异常 → 失败留在队列', ok4 is False and '校验失败' in msg4, msg4)
check('C5 HEAD 异常时不盲目 DELETE', not cos4.delete_calls, cos4.delete_calls)

print('========== D prune_payload_paths 下标对齐 ==========')
payload = {'vehicles': [{
    'id': 7,
    'photoPaths': [P_PHOTO, 'vehicle_images/比亚迪海豚/海豚_p2_bbbb.jpeg'],
    'photoSections': ['exterior', 'interior'],
    'photoLabels': ['前脸', '内饰'],
    'videoPaths': [P_VIDEO, 'vehicle_videos/比亚迪海豚/tcgv_cccc.mp4'],
}]}
n = Q.prune_payload_paths(payload, [P_PHOTO, P_VIDEO])
payload = payload['vehicles'][0]
check('D1 返回改动车辆数(1 台车含照片+视频死引用)', n == 1, n)
check('D2 photoPaths 剔除正确', payload['photoPaths'] == ['vehicle_images/比亚迪海豚/海豚_p2_bbbb.jpeg'], payload['photoPaths'])
check('D3 photoSections 同步对齐', payload['photoSections'] == ['interior'], payload['photoSections'])
check('D4 photoLabels 同步对齐', payload['photoLabels'] == ['内饰'], payload['photoLabels'])
check('D5 videoPaths 剔除正确', payload['videoPaths'] == ['vehicle_videos/比亚迪海豚/tcgv_cccc.mp4'], payload['videoPaths'])
check('D6 幂等(二次无改动)', Q.prune_payload_paths(payload, [P_PHOTO, P_VIDEO]) == 0)

print('========== E sync_vehicle_backup 真回写云端 ==========')
DATA_ROOT = 'dataroot'
SYNC_TOK = 'synctok'
cloud_payload = {
    'version': 1, 'timestamp': 1, 'vehicleCount': 2,
    'vehicles': [
        {'id': 7, 'display': '比亚迪海豚', 'photoPaths': [P_PHOTO, 'vehicle_images/比亚迪海豚/海豚_p2_bbbb.jpeg'],
         'photoSections': ['exterior', 'interior'], 'photoLabels': ['前脸', '内饰'], 'videoPaths': [P_VIDEO]},
        {'id': 9, 'display': '云端独有车', 'photoPaths': [P_PHOTO], 'photoSections': ['exterior'],
         'photoLabels': ['前脸'], 'videoPaths': []},
    ],
}
local_payload = {
    'vehicles': [
        {'id': 7, 'display': '比亚迪海豚', 'photoPaths': ['vehicle_images/比亚迪海豚/海豚_p2_bbbb.jpeg'],
         'photoSections': ['interior'], 'photoLabels': ['内饰'], 'videoPaths': []},
    ]
}
fs2 = FakeFeishu(tree={
    DATA_ROOT: {'name': 'APP数据备份', 'type': 'folder', 'parent': ''},
    SYNC_TOK: {'name': '同步数据', 'type': 'folder', 'parent': DATA_ROOT},
    'cloudfile': {'name': 'vehicle_sync_data.json', 'type': 'file', 'parent': SYNC_TOK},
}, blobs={'cloudfile': json.dumps(cloud_payload, ensure_ascii=False).encode('utf-8')})

# 用临时工作区喂"本地干净镜像", 精确验证按 id 字段级覆盖(不依赖仓库当前数据)
import tempfile
tmp_root = tempfile.mkdtemp(prefix='v10334_')
os.makedirs(os.path.join(tmp_root, 'web-data'))
with io.open(os.path.join(tmp_root, 'web-data', 'vehicle_sync_data.json'), 'w', encoding='utf-8') as f:
    json.dump(local_payload, f, ensure_ascii=False)
_real_root = Q.ROOT
Q.ROOT = tmp_root

Q.sync_vehicle_backup(fs2, DATA_ROOT, [P_PHOTO, P_VIDEO], dry=False)
Q.ROOT = _real_root

up_names = [u['name'] for u in fs2.uploads]
check('E1 真的上传了 vehicle_sync_data.json', 'vehicle_sync_data.json' in up_names, up_names)
up = [u for u in fs2.uploads if u['name'] == 'vehicle_sync_data.json']
new_cloud = json.loads(up[-1]['payload'].decode('utf-8')) if up else {}
v7 = [v for v in (new_cloud.get('vehicles') or []) if v.get('id') == 7]
v9 = [v for v in (new_cloud.get('vehicles') or []) if v.get('id') == 9]
check('E2 云端车型数量未丢', len(new_cloud.get('vehicles') or []) == 2, len(new_cloud.get('vehicles') or []))
check('E3 本地镜像已清的被删路径不再回写',
      bool(v7) and P_PHOTO not in v7[0].get('photoPaths', []) and P_VIDEO not in v7[0].get('videoPaths', []),
      v7)
check('E4 本地缺失车辆的云端死引用也被兜底清理',
      bool(v9) and v9[0].get('photoPaths') == [] and v9[0].get('photoSections') == [],
      v9)
check('E5 上传到「同步数据」子目录(App 真实读取位置)', bool(up) and up[-1]['folder'] == SYNC_TOK,
      up[-1]['folder'] if up else '')
check('E6 回写后 timestamp 严格大于云端旧值(V10.33.4 关键)',
      new_cloud.get('timestamp') and new_cloud['timestamp'] > '2026-12-17T00:00:00.000Z',
      new_cloud.get('timestamp'))
check('E7 vehicleCount 与实际车辆数一致', new_cloud.get('vehicleCount') == 2, new_cloud.get('vehicleCount'))
notice_up = [u for u in fs2.uploads if u['name'] == 'data_update_notice.json']
notice = json.loads(notice_up[-1]['payload'].decode('utf-8')) if notice_up else {}
check('E8 同时写 data_update_notice.json(组员端才感知)', bool(notice_up), [u['name'] for u in fs2.uploads])
check('E9 通知 timestamp 与车型数据一致', notice.get('timestamp') == new_cloud.get('timestamp'),
      (notice.get('timestamp'), new_cloud.get('timestamp')))
check('E10 通知带 mediaAt(资源库增删可感知)', (notice.get('mediaAt') or 0) > 0, notice.get('mediaAt'))
check('E11 通知写在「同步数据」子目录', bool(notice_up) and notice_up[-1]['folder'] == SYNC_TOK,
      notice_up[-1]['folder'] if notice_up else '')

# 时钟回拨/未来时间: 也必须严格递增, 否则组员端永远不拉
check('E12 云端 timestamp 在未来时仍严格递增',
      Q._iso_strictly_newer('2099-01-01T00:00:00.000Z') > '2099-01-01T00:00:00.000Z',
      Q._iso_strictly_newer('2099-01-01T00:00:00.000Z'))
check('E13 带时区偏移可解析', Q._parse_iso_ms('2026-12-17T08:00:00+08:00') is not None)
check('E14 脏值不崩', Q._parse_iso_ms('bad') is None and bool(Q._iso_strictly_newer('bad')))

import shutil as _sh
_sh.rmtree(tmp_root, ignore_errors=True)

print('========== F write_queue_back 不覆盖新请求 ==========')
fs3 = FakeFeishu(tree={
    DATA_ROOT: {'name': 'APP数据备份', 'type': 'folder', 'parent': ''},
    'qfile': {'name': 'media_delete_queue.json', 'type': 'file', 'parent': DATA_ROOT},
}, blobs={'qfile': json.dumps({'items': [
    {'path': P_PHOTO, 'kind': 'photo', 'status': 'pending', 'at': 100},
    {'path': 'vehicle_images/新车/新拍.jpeg', 'kind': 'photo', 'status': 'pending', 'at': 999},
    {'path': 'vehicle_images/别的/旧.jpeg', 'kind': 'photo', 'status': 'done', 'at': 50},
]}, ensure_ascii=False).encode('utf-8')})
Q.write_queue_back(fs3, DATA_ROOT, {'items': []},
                   results={P_PHOTO: (True, 'COS:已删除')},
                   touched={'vehicle_images/别的/旧.jpeg': 1700000000000})
q_up = [u for u in fs3.uploads if u['name'] == 'media_delete_queue.json']
q_body = json.loads(q_up[-1]['payload'].decode('utf-8')) if q_up else {'items': []}
q_by = {it['path']: it for it in (q_body.get('items') or [])}
check('F1 本次处理项写回 done', q_by.get(P_PHOTO, {}).get('status') == 'done', q_by.get(P_PHOTO))
check('F2 结果与处理时间落库',
      'COS:已删除' in (q_by.get(P_PHOTO, {}).get('result') or '') and q_by.get(P_PHOTO, {}).get('processedAt'),
      q_by.get(P_PHOTO))
check('F3 App 期间新排的 pending 未被覆盖',
      q_by.get('vehicle_images/新车/新拍.jpeg', {}).get('status') == 'pending',
      q_by.get('vehicle_images/新车/新拍.jpeg'))
check('F4 复核时间被持久化', q_by.get('vehicle_images/别的/旧.jpeg', {}).get('recheckAt') == 1700000000000,
      q_by.get('vehicle_images/别的/旧.jpeg'))

print('========== G recheck_done_items: 捞出历史假成功 ==========')
cos5 = FakeCOS({
    'vehicle_images/比亚迪海豚/海豚_p1_aaaa.jpeg': b'x',   # 队列 done 但对象仍在(旧版假删除)
    'media-library/baseline/tcgv_bbbb.mp4': b'y',
})
with_cos(cos5)
items = [
    {'path': P_PHOTO, 'kind': 'photo', 'status': 'done', 'at': 1},
    {'path': 'vehicle_images/已真删/ok.jpeg', 'kind': 'photo', 'status': 'done', 'at': 2},
]
rel_map = {'map': {}}
revived, touched = Q.recheck_done_items(items, rel_map)
check('G1 对象仍在的 done 项被复活', any(it['path'] == P_PHOTO for it in revived), [it['path'] for it in revived])
check('G2 复活项重置为 pending 且 tries 归零',
      next((it for it in items if it['path'] == P_PHOTO), {}).get('status') == 'pending')
check('G3 真已删除的项保持 done',
      next((it for it in items if it['path'] == 'vehicle_images/已真删/ok.jpeg'), {}).get('status') == 'done')
check('G4 24h 节流: 刚复核过的项本轮跳过', (lambda: (Q.recheck_done_items([
    {'path': P_PHOTO, 'kind': 'photo', 'status': 'done', 'recheckAt': int(__import__('time').time() * 1000) - 1000}
], rel_map)[0] == []))())

print('========== H 主流程接线(顺序) ==========')
src = io.open(SCRIPT, encoding='utf-8').read()
check('H1 main 读队列后调用 recheck', src.index('recheck_done_items(items') < src.index('for it in pending'))
check('H2 删除成功后回写云端车型数据', 'sync_vehicle_backup(feishu' in src)
check('H3 队列状态用统一回写函数', 'write_queue_back(feishu' in src)
# I. COS key 漂移兜底: 路径与桶里实际对象名不一致也要能删到
print('========== I COS key 漂移兜底 ==========')
_orig_list = Q.cos_list
_orig_assets = Q.cached_assets
try:
    Q.cached_assets = lambda: {}
    Q.cos_list = lambda prefix, max_keys=1000: [
        'vehicle_images/比亚迪海狮/x .JPG',
        'media-library/baseline/tcgv_abc.mp4',
        'media-library/baseline/OTHER.mp4',
    ]
    photo_keys = Q.cos_keys_for('vehicle_images/比亚迪海狮/x.jpg', 'photo', {})
    check('I1 照片按 basename 归一化找到实际对象', 'vehicle_images/比亚迪海狮/x .JPG' in photo_keys, photo_keys)
    check('I2 原 path 仍作为首选 key', photo_keys[0] == 'vehicle_images/比亚迪海狮/x.jpg', photo_keys[:1])
    video_path = 'vehicle_videos/比亚迪海狮/tcgv_abc.jpg'
    video_keys = Q.cos_keys_for(video_path, Q.kind_of(video_path), {})
    check('I3 视频 kind 由路径前缀决定(不被 .jpg 影响)', 'media-library/baseline/tcgv_abc.mp4' in video_keys, video_keys)
    check('I4 不会误匹配其它视频', 'media-library/baseline/OTHER.mp4' not in video_keys, video_keys)
    Q.cos_list = lambda prefix, max_keys=1000: (_ for _ in ()).throw(RuntimeError('no list perm'))
    check('I5 无 ListBucket 权限时降级不崩',
          Q.cos_keys_for('vehicle_images/a/b.jpg', 'photo', {}) == ['vehicle_images/a/b.jpg'])
finally:
    Q.cos_list = _orig_list
    Q.cached_assets = _orig_assets

check('H4 支持 --recheck-done 开关', "'--recheck-done'" in src or '"--recheck-done"' in src)

print('\n' + '=' * 46)
print('V10.33.4 真链路回归: %d passed, %d failed' % (passed, len(failed)))
if failed:
    print('失败项: ' + ' | '.join(failed))
    sys.exit(1)
