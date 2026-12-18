#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
打包 sts-service 为 SCF 控制台可直接上传的自包含 zip。

关键约束（2026-12-18 修复）：
1. sts-service/cos-list.js、sts-service/cos-ops.js 只是转发壳，真实实现位于
   cloudfunctions/cos-sts/ 下。直接打包会在云上 init 阶段 require 失败，
   表现为 InvokeFunction 返回 statusCode 443 / "0 code exit unexpected"。
   因此打包时必须用真实实现覆盖同名文件。
2. 线上函数 InstallDependency=FALSE，不会按 package.json 自动装依赖，
   所以默认把 node_modules 一并打进包（可用 --no-node-modules 关闭）。

用法：
  python3 scripts/pack_sts_service.py                      # 输出 build/sts-service.zip
  python3 scripts/pack_sts_service.py --out /path/x.zip
  python3 scripts/pack_sts_service.py --no-node-modules
"""
from __future__ import print_function
import argparse
import os
import subprocess
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HERE = os.path.dirname(os.path.abspath(__file__))
SRC_DIR = os.path.join(ROOT, 'sts-service')
IMPL_DIR = os.path.join(ROOT, 'cloudfunctions', 'cos-sts')

SKIP_NAMES = {'__pycache__', '.DS_Store', 'tests', '.git'}
SKIP_EXT = ('.log', '.zip', '.pyc')
REQUIRED = ['index.js', 'feishu-proxy.js', 'package.json']
# 转发壳 -> 用 cloudfunctions/cos-sts 下的真实实现覆盖
OVERRIDE_FILES = ['cos-list.js', 'cos-ops.js']


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=os.path.join(ROOT, 'build', 'sts-service.zip'))
    ap.add_argument('--no-node-modules', action='store_true',
                    help='不打包 node_modules（仅当函数启用“在线安装依赖”时才可用）')
    ap.add_argument('--quiet', action='store_true')
    ap.add_argument('--skip-env-check', action='store_true',
                    help='跳过 COS 环境变量命名校验(仅在本地做包体实验时使用)')
    args = ap.parse_args()

    if not os.path.isdir(SRC_DIR):
        print('[pack] 源目录不存在: %s' % SRC_DIR)
        return 1

    missing = [f for f in REQUIRED if not os.path.isfile(os.path.join(SRC_DIR, f))]
    if missing:
        print('[pack] 缺少必需文件: %s' % ', '.join(missing))
        return 1

    overrides = {}
    for name in OVERRIDE_FILES:
        real = os.path.join(IMPL_DIR, name)
        if not os.path.isfile(real):
            print('[pack] 缺少实现文件: %s' % real)
            return 1
        overrides[name] = real

    skip_names = set(SKIP_NAMES)
    if not args.no_node_modules:
        if not os.path.isdir(os.path.join(SRC_DIR, 'node_modules')):
            print('[pack] 警告: 未找到 node_modules，请先在 sts-service 下执行 '
                  'npm install --omit=dev')
        else:
            # 源码内可能存在其他 node_modules，只保留顶层
            pass
    else:
        skip_names.add('node_modules')

    # V10.34.1: 打包前先过环境变量命名门禁 —— 代码读 TCG_COS_*, 控制台按 COS_* 配,
    # 事故就是这么来的。这里做静态校验(零依赖/不联网), 漂移就直接拒绝打包。
    if not args.skip_env_check:
        check = subprocess.run(
            ['node', os.path.join(HERE, 'check_cos_env_naming.js')],
            cwd=ROOT, capture_output=True, text=True)
        if check.returncode != 0:
            sys.stderr.write(check.stdout + check.stderr)
            sys.stderr.write('[pack] 环境变量命名校验未通过, 已中止打包\n')
            return 1
        if not args.quiet:
            print('[pack] 环境变量命名校验: PASS')

    out_dir = os.path.dirname(os.path.abspath(args.out))
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir)

    added = []
    with zipfile.ZipFile(args.out, 'w', zipfile.ZIP_DEFLATED) as zf:
        for root, dirs, files in os.walk(SRC_DIR):
            rel_root = os.path.relpath(root, SRC_DIR)
            if rel_root == '.':
                dirs[:] = [d for d in dirs if d not in skip_names]
            for name in sorted(files):
                if name in skip_names or name.endswith(SKIP_EXT):
                    continue
                full = os.path.join(root, name)
                rel = os.path.relpath(full, SRC_DIR).replace(os.sep, '/')
                if rel in overrides:
                    full = overrides[rel]
                    zf.write(full, rel)
                    added.append(rel + '  <- 覆盖自 cloudfunctions/cos-sts/' + rel)
                    continue
                zf.write(full, rel)
                added.append(rel)

    size = os.path.getsize(args.out)
    if not args.quiet:
        print('[pack] 输出: %s (%.1f KB, %d 个文件)' % (args.out, size / 1024.0, len(added)))
        shown = [x for x in added if not x.startswith('node_modules/')]
        for rel in shown:
            print('   + %s' % rel)
        hidden = len(added) - len(shown)
        if hidden:
            print('   + node_modules/ (另有 %d 个文件)' % hidden)
    return 0


if __name__ == '__main__':
    sys.exit(main())
