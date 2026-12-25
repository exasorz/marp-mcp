# marp-mcp

Generate standalone HTML slides from Marp Markdown using a stdio MCP server. Requires Node.js 20 or later and npm. Docker and a browser installation are not required.

## Configure an MCP client

Add this `mcpServers` entry to your client's configuration. Set `MARP_OUTPUT_DIR` to an absolute path accessible to the client.

```json
{
  "mcpServers": {
    "marp": {
      "command": "npx",
      "args": ["-y", "github:exasorz/marp-mcp"],
      "env": {
        "MARP_OUTPUT_DIR": "/absolute/path/to/slides",
        "MARP_DEFAULT_THEME": "default",
        "MARP_BASE_URL": "http://localhost:8080/slides"
      }
    }
  }
}
```

On Windows, an example `MARP_OUTPUT_DIR` is `C:\\slides` in JSON. `MARP_BASE_URL` is optional; remove it if you do not need URLs in tool responses. This server does not serve files over HTTP. To use the URL, configure a separate web server to serve the output directory.

## Environment variables

| Variable | Description |
| --- | --- |
| `MARP_OUTPUT_DIR` | Directory for generated HTML. Defaults to `./output`, resolved relative to the process working directory. The directory is created if it does not exist. |
| `MARP_BASE_URL` | Optional public HTTP(S) base URL. When set, the server appends the output filename to it in the response. Query strings, fragments, and credentials are not allowed. |
| `MARP_DEFAULT_THEME` | Default theme: `default`, `gaia`, or `uncover`. Defaults to `default`. |

## Tool

`create_marp_slide` accepts these arguments:

- `markdown` (required): Marp Markdown. If front matter is absent, `marp: true` is added. Existing front matter is preserved and its `marp` value is set to `true`.
- `filename` (optional): Output filename, with or without the `.html` extension. A unique name is generated when omitted. Path separators and unsafe characters are sanitized. An existing file with the same name is overwritten.
- `theme` (optional): `default`, `gaia`, or `uncover`. This overrides `MARP_DEFAULT_THEME` and any theme in the Markdown.

On success, the tool returns the absolute output path and, when configured, a URL. On failure, the MCP response includes the reason and a suggested fix. It also returns `code`, `reason`, and `details`—for example, the rejected CSS value or attribute—in `structuredContent` for programmatic diagnostics. Inputs that cannot produce standalone HTML, such as external images, external CSS, and scripts, are rejected. Ordinary links and PNG/JPEG/GIF/WebP/AVIF data-URI images are allowed. Output from the built-in `default`, `gaia`, and `uncover` themes is validated; themes with external resources and user-provided scripts are rejected. Gaia's external font import is removed, so a local fallback font is used. Slides use the `bare` template and do not include Bespoke navigation. HTML is enabled: only process Markdown from sources you trust. Review the destination's security separately before publishing generated files.

## Development

```bash
npm install
npm test
```

The `prepare` script compiles TypeScript after GitHub installation. `dist/index.js` and `dist/validate.js` are tracked in Git; run `npm run build` after changing their corresponding source files.

---

# marp-mcp（日本語）

Marp 形式の Markdown から、単独で表示できる HTML スライドを生成する stdio MCP サーバーです。Node.js 20 以降と npm が必要です。Docker やブラウザーのインストールは不要です。

## MCP クライアントへの登録

クライアントの設定ファイルに次の `mcpServers` を追加します。`MARP_OUTPUT_DIR` はクライアントからアクセス可能な絶対パスに変更してください。

```json
{
  "mcpServers": {
    "marp": {
      "command": "npx",
      "args": ["-y", "github:exasorz/marp-mcp"],
      "env": {
        "MARP_OUTPUT_DIR": "/absolute/path/to/slides",
        "MARP_DEFAULT_THEME": "default",
        "MARP_BASE_URL": "http://localhost:8080/slides"
      }
    }
  }
}
```

Windows の場合、JSON 内の `MARP_OUTPUT_DIR` は `C:\\slides` のように指定します。`MARP_BASE_URL` は任意です。応答に URL が不要な場合は設定を削除してください。このサーバーは HTTP 配信を行いません。URL を利用するには、別途出力ディレクトリを Web サーバーで配信してください。

## 環境変数

| 変数 | 説明 |
| --- | --- |
| `MARP_OUTPUT_DIR` | HTML の保存先。未設定時はプロセスの作業ディレクトリを基準とする `./output` です。存在しない場合は作成します。 |
| `MARP_BASE_URL` | 任意の公開先 HTTP(S) ベース URL。設定時はファイル名を連結して応答します。クエリ、フラグメント、認証情報は指定できません。 |
| `MARP_DEFAULT_THEME` | デフォルトテーマ。`default`、`gaia`、`uncover` のいずれか。未設定時は `default` です。 |

## ツール

`create_marp_slide` は次の引数を受け取ります。

- `markdown`（必須）: Marp 形式の Markdown。フロントマターがない場合は `marp: true` を追加します。既存のフロントマターは保持し、`marp` を `true` に設定します。
- `filename`（任意）: `.html` の有無を問わない出力ファイル名です。未指定時は一意な名前を生成します。パス区切り文字などを無害化し、同名ファイルは上書きします。
- `theme`（任意）: `default`、`gaia`、`uncover`。指定すると `MARP_DEFAULT_THEME` および Markdown 内のテーマより優先されます。

成功時は保存先の絶対パスと、設定されていれば URL を返します。失敗時は MCP 応答に原因と修正ヒントを含めます。また、呼び出し側で扱えるよう `code`、`reason`、拒否された CSS 値や属性などの `details` を `structuredContent` にも返します。外部画像、外部 CSS、スクリプトなど、単独 HTML の条件を満たさない入力は拒否します。通常のリンクと PNG/JPEG/GIF/WebP/AVIF の data URI 画像は利用できます。組み込みの `default`、`gaia`、`uncover` テーマは生成後に検証し、外部リソースを含むテーマや利用者指定のスクリプトは拒否します。Gaia の外部フォント読み込みは削除されるため、ローカルの代替フォントを使います。`bare` テンプレートで生成するため、Bespoke のナビゲーション機能は含まれません。HTML タグを許可するため、信頼できる入力だけを使用してください。生成したファイルを公開する場合は、公開先の安全性を別途確認してください。

## 開発

```bash
npm install
npm test
```

GitHub からのインストール時は `prepare` スクリプトが TypeScript をコンパイルします。`dist/index.js` と `dist/validate.js` は Git 管理対象です。対応するソースを変更した後は `npm run build` で更新してください。
