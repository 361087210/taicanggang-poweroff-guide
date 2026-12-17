#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
打包 sts-service 为 SCF 控制台可直接上传的 zip。

只打源码与 package.json，不打 node_modules（SCF 上传时会按 package.json 在线装依赖）。
排除规则：__pycache__、.DS_Store、*.log、tests、zip 自身。

用法：
  python3 scripts/pack_sts_service.py                    # 输出 build/sts-service.zip
  python3 scripts/pack_sts_service.py --out /path/x.zip
"""
from __future__ import print_function
import argparse
import os
import sys
import zipfile

SRC_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'sts-service')
SKIP_NAMES = {'node_modules', '__pycache__', '.DS_Store', 'tests', '.git'}
SKIP_EXT = ('.log', '.zip', '.pyc')
REQUIRED = ['index.js', 'feishu-proxy.js', 'package.json']


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=os.path.join(
        os.path.dirname(SRC_DIR), 'build', 'sts-service.zip'))
    ap.add_argument('--quiet', action='store_true')
    args = ap.parse_args()

    if not os.path.isdir(SRC_DIR):
        print('[pack] 源目录不存在: %s' % SRC_DIR)
        return 1

    missing = [f for f in REQUIRED if not os.path.isfile(os.path.join(SRC_DIR, f))]
    if missing:
        print('[pack] 缺少必需文件: %s' % ', '.join(missing))
        return 1

    out_dir = os.path.dirname(os.path.abspath(args.out))
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir)

    added = []
    with zipfile.ZipFile(args.out, 'w', zipfile.ZIP_DEFLATED) as zf:
        for root, dirs, files in os.walk(SRC_DIR):
            dirs[:] = [d for d in dirs if d not in SKIP_NAMES]
            for name in sorted(files):
                if name in SKIP_NAMES or name.endswith(SKIP_EXT):
                    continue
                full = os.path.join(root, name)
                rel = os.path.relpath(full, SRC_DIR).replace(os.sep, '/')
                zf.write(full, rel)
                added.append(rel)

    size = os.path.getsize(args.out)
    if not args.quiet:
        print('[pack] 输出: %s (%.1f KB, %d 个文件)' % (args.out, size / 1024.0, len(added)))
        for rel in added:
            print('   + %s' % rel)
    return 0


if __name__ == '__main__':
    sys.exit(main())
