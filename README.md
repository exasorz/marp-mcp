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
        "MARP_BASE_URI": "http://localhost:8080/slides"
      }
    }
  }
}
```

On Windows, an example `MARP_OUTPUT_DIR` is `C:\\slides` in JSON. `MARP_BASE_URI` is optional; when omitted, the server returns absolute paths under `MARP_OUTPUT_DIR`. Set it to an HTTP(S) URL (for example `http://localhost:8080/slides`), an absolute local path (for example `C:\\published\\slides` in JSON), or an absolute UNC path (for example `\\\\server\\share\\slides` in JSON). The server only constructs public paths: it does not copy files or provide HTTP hosting. Configure the mapping or HTTP server separately so the agent can read the Markdown. The old `MARP_BASE_URL` variable is no longer used.

## Environment variables

| Variable | Description |
| --- | --- |
| `MARP_OUTPUT_DIR` | Directory for generated HTML. Defaults to `./output`, resolved relative to the process working directory. The directory is created if it does not exist. |
| `MARP_BASE_URI` | Optional public HTTP(S) URL, absolute local directory, or UNC directory. The GUID and filename are appended. URL query strings, fragments, and credentials are not allowed. When unset, actual absolute output paths are returned. |
| `MARP_DEFAULT_THEME` | Default theme: `default`, `gaia`, or `uncover`. Defaults to `default`. |

## Tools

`create_marp_slide` creates a slide, and `revise_marp_slide` updates one. Both accept:

- `filename` (required): Output filename, with or without `.html`. Path separators and unsafe characters are sanitized.
- `markdown` (required): Full Marp Markdown. The saved Markdown is the original input; the conversion inserts or updates `marp: true` as necessary.
- `theme` (optional): `default`, `gaia`, or `uncover`. On creation, it defaults to `MARP_DEFAULT_THEME`; on revision, it overrides the saved theme, then falls back to `MARP_DEFAULT_THEME` for older slides without metadata. The default is `default`.
- `workDir` (required only for revision): GUID returned by the creation tool, not a filesystem path.

Creation writes the HTML, Markdown, and internal metadata to a new GUID folder. Both tools return `workDir`, `htmlPath`, and `markdownPath`; the latter two are public paths resolved using `MARP_BASE_URI`. To revise, the agent reads `markdownPath`, edits the Markdown, and sends the full revised text with the same `workDir`. A changed filename renames the pair and removes the old files after success. Unexpected name collisions are rejected. Existing folders without metadata can be revised if they contain exactly one matching HTML/Markdown pair. Conversion and validation occur before replacement; on failure, the server attempts to restore the previous files. Multiple files cannot be replaced atomically, and a crash or failed rollback may require manual recovery from the backup path reported in the error. On failure, the MCP response includes the reason and a suggested fix. It also returns `code`, `reason`, and `details`—for example, the rejected CSS value or attribute—in `structuredContent` for programmatic diagnostics. Inputs that cannot produce standalone HTML, such as external images, external CSS, and scripts, are rejected. Ordinary links and PNG/JPEG/GIF/WebP/AVIF data-URI images are allowed. Output from the built-in `default`, `gaia`, and `uncover` themes is validated; themes with external resources and user-provided scripts are rejected. Gaia's external font import is removed, so a local fallback font is used. Slides use the `bare` template and do not include Bespoke navigation. HTML is enabled: only process Markdown from sources you trust. Review the destination's security separately before publishing generated files.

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
        "MARP_BASE_URI": "http://localhost:8080/slides"
      }
    }
  }
}
```

Windows の場合、JSON 内の `MARP_OUTPUT_DIR` は `C:\\slides` のように指定します。`MARP_BASE_URI` は任意で、未指定時は `MARP_OUTPUT_DIR` 内の絶対パスを返します。HTTP(S) URL（例: `http://localhost:8080/slides`）、絶対ローカルパス（JSON 例: `C:\\published\\slides`）、UNC パス（JSON 例: `\\\\server\\share\\slides`）を設定できます。この設定は公開パスの組み立てのみを行い、ファイルのコピーや HTTP 配信は行いません。エージェントが Markdown を読めるよう、パスマッピングや Web サーバーを別途設定してください。旧変数 `MARP_BASE_URL` は使用しません。

## 環境変数

| 変数 | 説明 |
| --- | --- |
| `MARP_OUTPUT_DIR` | HTML の保存先。未設定時はプロセスの作業ディレクトリを基準とする `./output` です。存在しない場合は作成します。 |
| `MARP_BASE_URI` | 任意の公開先 HTTP(S) URL、絶対ローカルディレクトリ、または UNC ディレクトリ。GUID とファイル名を連結します。URL のクエリ、フラグメント、認証情報は指定できません。未設定時は実際の出力先の絶対パスを返します。 |
| `MARP_DEFAULT_THEME` | デフォルトテーマ。`default`、`gaia`、`uncover` のいずれか。未設定時は `default` です。 |

## ツール

`create_marp_slide` はスライドを新規作成し、`revise_marp_slide` は既存のスライドを修正します。どちらも次の引数を受け取ります。

- `filename`（必須）: `.html` の有無を問わない出力ファイル名です。パス区切り文字などは無害化されます。
- `markdown`（必須）: Marp 形式の Markdown 全文です。保存する Markdown は入力をそのまま保持し、変換時には必要に応じて `marp: true` を設定します。
- `theme`（任意）: `default`、`gaia`、`uncover`。生成時は `MARP_DEFAULT_THEME`、修正時は保存されたテーマがデフォルトになります。メタデータがない旧形式では環境変数を使い、未設定の場合は `default` です。
- `workDir`（修正時のみ必須）: 作成ツールが返した GUID 識別子です。ファイルシステムのパスではありません。

作成時は GUID フォルダに HTML、Markdown、内部メタデータを保存します。両ツールは `workDir`、`htmlPath`、`markdownPath` を返し、後者2つは `MARP_BASE_URI` に基づく公開パスです。修正するには、エージェントが `markdownPath` を読み取って編集し、同じ `workDir` と修正版 Markdown 全文を渡します。ファイル名を変更した場合は、更新成功後に旧ファイルを削除します。予期しない同名ファイルとの衝突は拒否します。メタデータがない既存フォルダも、同名の HTML・Markdown が1組だけ存在すれば修正できます。変換と検証を済ませてから差し替え、失敗時は旧ファイルの復元を試みます。複数ファイルを同時に原子的に置換することはできず、強制終了や復元失敗時はエラーに表示されるバックアップの手動復旧が必要な場合があります。失敗時は MCP 応答に原因と修正ヒントを含めます。また、呼び出し側で扱えるよう `code`、`reason`、拒否された CSS 値や属性などの `details` を `structuredContent` にも返します。外部画像、外部 CSS、スクリプトなど、単独 HTML の条件を満たさない入力は拒否します。通常のリンクと PNG/JPEG/GIF/WebP/AVIF の data URI 画像は利用できます。組み込みの `default`、`gaia`、`uncover` テーマは生成後に検証し、外部リソースを含むテーマや利用者指定のスクリプトは拒否します。Gaia の外部フォント読み込みは削除されるため、ローカルの代替フォントを使います。`bare` テンプレートで生成するため、Bespoke のナビゲーション機能は含まれません。HTML タグを許可するため、信頼できる入力だけを使用してください。生成したファイルを公開する場合は、公開先の安全性を別途確認してください。

## 開発

```bash
npm install
npm test
```

GitHub からのインストール時は `prepare` スクリプトが TypeScript をコンパイルします。`dist/index.js` と `dist/validate.js` は Git 管理対象です。対応するソースを変更した後は `npm run build` で更新してください。
