#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
T-RELEASE-SPLIT: 发版产物超 20MB 拆卷上传逻辑(不联网)

背景(v10.34.1 线上失败):
  Sync Release to Feishu 上传 21,767,986 B 的 iOS IPA 时, 即使走分片预上传也被
  飞书拒绝: `预上传失败[...ipa]: file size beyond limit.` —— 云空间单文件硬上限
  20MB, 分片只解决带宽/成功率, 不突破体积。修法是 >20MB 自动拆卷 + 合并说明。

本测试只校验"拆卷数学 + 切分可还原 + 云端期望文件名", 不触碰任何飞书接口:
  网络层由 workflow 实跑验证, 这里保证不联网也能挡住卷数算错、切分丢字节、
  终验按原名找而误判缺失这类问题。
"""
import os
import sys
import hashlib
import tempfile

# sync_release_to_feishu 在 import 时会 `import requests`, 但本测试全程不联网。
# CI 的 ubuntu-latest 镜像不一定预装 requests —— 缺了就注入一个"调用即报错"的
# 桩, 既让 import 过得去, 也保证测试真去发请求时立刻暴露(而不是悄悄跑通)。
try:
    import requests  # noqa: F401
except ImportError:
    import types
    _stub = types.ModuleType('requests')

    def _blocked(*_a, **_k):
        raise RuntimeError('测试不联网, 不应调用 requests')

    _stub.get = _stub.post = _stub.delete = _blocked
    sys.modules['requests'] = _stub

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'scripts'))

os.environ.setdefault('FEISHU_APP_ID', 'cli_test_only')
os.environ.setdefault('FEISHU_APP_SECRET', 'test_only')

import sync_release_to_feishu as S  # noqa: E402

PASSED, FAILED = 0, 0


def check(name, cond, detail=''):
    global PASSED, FAILED
    if cond:
        PASSED += 1
        print(f'  ✓ {name}')
    else:
        FAILED += 1
        print(f'  ✗ {name}' + (f' —— {detail}' if detail else ''))


MB = 1024 * 1024


def t1_part_math():
    print('\n[T1] 卷数计算与分卷命名')
    limit = S.FEISHU_SINGLE_LIMIT
    check('单文件上限就是 20MB', limit == 20 * MB, f'got={limit}')
    check('每卷 19MB 且小于上限', S.SPLIT_PART_SIZE == 19 * MB and S.SPLIT_PART_SIZE < limit,
          f'part={S.SPLIT_PART_SIZE}')

    # v10.34.1 实际失败的那个 IPA
    ipa = 'tcg_poweroff_v10.34.1_ios.ipa'
    size = 21767986
    parts = S.split_part_names(ipa, size)
    check('21.7MB IPA 拆成 2 卷', len(parts) == 2, str(parts))
    check('卷名格式 part01/part02', parts == [ipa + '.part01', ipa + '.part02'], str(parts))
    check('卷数×每卷容量足以覆盖原文件', len(parts) * S.SPLIT_PART_SIZE >= size)

    # 边界: 恰好 20MB 不拆; 20MB+1 才拆
    check('恰好 20MB 不拆卷', S.split_part_names('a.apk', limit) == ['a.apk'])
    two = S.split_part_names('a.apk', limit + 1)
    check('20MB+1 拆成 2 卷', len(two) == 2, str(two))

    # 卷数达三位时宽度自适应, 避免 part100 与 part99 排序错乱
    many = S.split_part_names('big.bin', S.SPLIT_PART_SIZE * 100 + 1)
    check('100+ 卷时序号宽度为 3', len(many) == 101 and many[0].endswith('.part001'),
          many[0] if many else 'empty')


def t2_expected_names():
    print('\n[T2] 云端期望文件名(终验基准)')
    tmp = tempfile.mkdtemp(prefix='rel_split_expect_')
    try:
        small = os.path.join(tmp, 'small.apk')
        with open(small, 'wb') as f:
            f.write(b'x' * 1024)
        check('小文件期望名就是它自己', S.expected_feishu_names(small) == ['small.apk'])

        big = os.path.join(tmp, 'big.ipa')
        with open(big, 'wb') as f:
            f.seek(S.FEISHU_SINGLE_LIMIT)
            f.write(b'x')
        expect = S.expected_feishu_names(big)
        check('超限文件期望含分卷', expect[:2] == ['big.ipa.part01', 'big.ipa.part02'], str(expect))
        check('期望里带合并说明', expect[-1] == 'big.ipa' + S.SPLIT_NOTE_SUFFIX, str(expect))
        check('期望不含原始文件名(否则终验必红)',
              'big.ipa' not in expect, str(expect))
    finally:
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)


def t3_split_roundtrip():
    print('\n[T3] 切分后可逐字节还原')
    tmp = tempfile.mkdtemp(prefix='rel_split_rt_')
    try:
        src = os.path.join(tmp, 'payload.bin')
        # 用非随机但不可压缩的字节流, 覆盖"末卷不足一整卷"的分支
        total = 3 * MB + 12345
        data = bytes((i * 37 + 11) % 256 for i in range(1024)) * (total // 1024)
        data += bytes((i * 7) % 256 for i in range(total - len(data)))
        with open(src, 'wb') as f:
            f.write(data)
        check('构造样本大小正确', os.path.getsize(src) == total)

        names = ['payload.bin.part01', 'payload.bin.part02', 'payload.bin.part03', 'payload.bin.part04']
        sizes = S.split_file_to_parts(src, tmp, names, part_size=MB)
        check('4 卷字节数累加等于原文件', sum(sizes) == total, f'{sizes} vs {total}')
        check('前 3 卷满 1MB, 末卷为余数',
              sizes[:3] == [MB, MB, MB] and sizes[3] == total - 3 * MB, str(sizes))

        merged = b''.join(open(os.path.join(tmp, n), 'rb').read() for n in names)
        check('有序拼接后 sha256 与原文件一致',
              hashlib.sha256(merged).hexdigest() == hashlib.sha256(data).hexdigest())
    finally:
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)


def t4_merge_note():
    print('\n[T4] 合并说明可操作')
    note = S.build_merge_note('x.ipa', 21767986, ['x.ipa.part01', 'x.ipa.part02'],
                              [19922944, 1845042])
    check('说明含原始文件大小', '21,767,986' in note)
    check('说明含分卷清单', 'x.ipa.part01' in note and 'x.ipa.part02' in note)
    check('说明含 Linux 合并命令', 'cat x.ipa.part01 x.ipa.part02 > x.ipa' in note)
    check('说明含 Windows 合并命令', 'copy /b x.ipa.part01+x.ipa.part02 x.ipa' in note)
    check('说明声明拼接不重新打包', '未重新打包' in note)


def t5_upload_file_routing():
    print('\n[T5] upload_file 路由: 超限走拆卷, 不落到分片')
    calls = {}
    orig_split, orig_multi, orig_all = S.upload_split, S.upload_multipart, S.upload_all_once
    orig_cleanup = S.cleanup_split_residue
    try:
        S.upload_split = lambda token, folder, p: calls.setdefault('split', p) or {'file_token': 't1'}
        S.upload_multipart = lambda token, folder, p: calls.setdefault('multi', p) or {'file_token': 't2'}
        S.upload_all_once = lambda token, folder, p, n=None: {'code': 0, 'data': {'file_token': 't3'}}
        S.cleanup_split_residue = lambda *a, **k: None

        tmp = tempfile.mkdtemp(prefix='rel_split_route_')
        try:
            big = os.path.join(tmp, 'b.ipa')
            with open(big, 'wb') as f:
                f.seek(S.FEISHU_SINGLE_LIMIT)
                f.write(b'x')
            S.upload_file('tk', 'fd', big)
            check('超 20MB 走 upload_split', calls.get('split') == big, str(calls))
            check('超 20MB 不调 upload_multipart', 'multi' not in calls, str(calls))

            calls.clear()
            small = os.path.join(tmp, 's.apk')
            with open(small, 'wb') as f:
                f.write(b'y' * 1024)
            S.upload_file('tk', 'fd', small)
            check('小文件走 upload_all', 'split' not in calls and 'multi' not in calls, str(calls))
        finally:
            import shutil
            shutil.rmtree(tmp, ignore_errors=True)
    finally:
        S.upload_split, S.upload_multipart, S.upload_all_once = orig_split, orig_multi, orig_all
        S.cleanup_split_residue = orig_cleanup


def main():
    print('=' * 60)
    print('  T-RELEASE-SPLIT 发版产物拆卷上传')
    print('=' * 60)
    t1_part_math()
    t2_expected_names()
    t3_split_roundtrip()
    t4_merge_note()
    t5_upload_file_routing()
    print('\n' + '=' * 60)
    print(f'  结果: 通过 {PASSED} / 失败 {FAILED}')
    print('=' * 60)
    return 0 if FAILED == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
