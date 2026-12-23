#!/usr/bin/env python3
"""アップデート用リリース補助。

使い方:
  # 更新先URLを設定する（初回のみ。base-url は2ファイルを置くフォルダのURL）
  python3 release.py --base-url https://raw.githubusercontent.com/<user>/<repo>/main/chiikawa-market

  # バージョンを上げて .meta.js を再生成する（更新のたび）
  python3 release.py --bump patch   # 1.2.0 -> 1.2.1
  python3 release.py --bump minor   # 1.2.0 -> 1.3.0

やること:
  - .user.js のヘッダーに @updateURL（.meta.js）と @downloadURL（.user.js）を入れる
  - 署名ブロックと起動ログのバージョン表記を合わせる
  - .meta.js（Tampermonkeyがアップデート確認で読む軽量ヘッダー）を再生成する
あとは2ファイルを同じ場所へアップロードすれば、Tampermonkeyが
@version の上がった版を検知してアップデートできます。
"""
import argparse
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent
USER_JS = HERE / "chiikawa-market-fast-buy.user.js"
META_JS = HERE / "chiikawa-market-fast-buy.meta.js"


def bump(version: str, kind: str) -> str:
    major, minor, patch = (int(x) for x in version.split("."))
    if kind == "major":
        return f"{major + 1}.0.0"
    if kind == "minor":
        return f"{major}.{minor + 1}.0"
    return f"{major}.{minor}.{patch + 1}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", help="2ファイルを置くフォルダのURL（末尾スラッシュ不要）")
    ap.add_argument("--bump", choices=["patch", "minor", "major"], help="バージョンを上げる")
    ap.add_argument("--dry-run", action="store_true", help="書き込まずに結果だけ表示")
    args = ap.parse_args()

    s = USER_JS.read_text()
    m = re.search(r"// @version\s+(\d+\.\d+\.\d+)", s)
    if not m:
        print("@version が見つかりません", file=sys.stderr)
        return 1
    version = m.group(1)
    if args.bump:
        new_version = bump(version, args.bump)
        s = s.replace(f"@version      {version}", f"@version      {new_version}")
        s = s.replace(f"Version: {version}", f"Version: {new_version}")
        s = s.replace(f"const VERSION = '{version}'", f"const VERSION = '{new_version}'")
        version = new_version

    if args.base_url:
        base = args.base_url.rstrip("/")
        update_url = f"{base}/chiikawa-market-fast-buy.meta.js"
        download_url = f"{base}/chiikawa-market-fast-buy.user.js"
        # 既存の行があれば置換、なければ @author の次に挿入
        for key, url in (("@downloadURL", download_url), ("@updateURL", update_url)):  # @author直下への挿入順の都合で逆順
            line = f"// {key:<14}{url}"
            if re.search(rf"// {key}\s+\S+", s):
                s = re.sub(rf"// {key}\s+\S+", line, s, count=1)
            else:
                s = re.sub(r"(// @author.*\n)", r"\1" + line + "\n", s, count=1)

    header = s.split("// ==/UserScript==")[0] + "// ==/UserScript==\n"
    if args.dry_run:
        print(header)
        print(f"(dry-run) version={version} / 書き込みなし")
        return 0
    USER_JS.write_text(s)
    META_JS.write_text(header)
    print(f"OK version={version}")
    print(header)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
