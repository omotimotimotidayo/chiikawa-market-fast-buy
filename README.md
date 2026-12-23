# ちいかわマーケット 内部API最速検知＆自動カート投入

Tampermonkey用ユーザースクリプト。https://chiikawamarket.jp 専用。

## インストール
Tampermonkeyを入れたブラウザで、次のリンクを開いてインストールしてください。

https://raw.githubusercontent.com/omotimotimotidayo/chiikawa-market-fast-buy/main/chiikawa-market-fast-buy.user.js

`@updateURL` / `@downloadURL` 設定済みのため、以降はTampermonkeyが自動でアップデート確認します。

## 機能
- 開閉式・ドラッグ移動式パネル（ヘッダーを掴んで移動、タップで開閉、ダブルクリックで右下に戻す）
- キーワード検索欄2つ（＋で最大10欄）、各欄に数量1〜10
- Shopify内部APIだけで最速検知（コレクションAPI `/collections/<対象>/products.json`＋検索APIポーリング＋候補学習＋単品API高速経路＋通信傍受）
- 対象コレクションはパネルで指定可能（URL貼り付け可。空欄なら開いているコレクション、無ければ全商品 `all`）
- バックグラウンドでカート投入して決済画面へ移行。**決済画面の支払いは手動**
- 二重投入防止（事前カート確認・タブ間ロック・投入後照合）、購入制限時は数量を下げて確保優先

## 更新手順（開発側）
```sh
python3 release.py --bump patch   # バージョン上げ＋.meta.js再生成
# chiikawa-market-fast-buy.user.js と .meta.js をこのリポジトリへpush
```

Author: Muse
