# Setup

For local development, copy `.env.example` to `.env` and set `OPENROUTER_API_KEY`. The recommended cheap chat model is `google/gemma-3-4b-it`. `.env` is git-ignored; do not commit API keys. OpenRouter chat and embedding requests add `provider.zdr: true`.

Environment keys are never written to `data.json` or to Obsidian's secret storage. Each is applied only to the endpoint it was meant for. `LLM_CHAT_KEY` / `LLM_EMBEDDING_KEY` apply to the provider whose URL equals `LLM_CHAT_URL` / `LLM_EMBEDDING_URL` (or, when no URL variable is set, to a loopback server such as Ollama), `OPENROUTER_API_KEY` applies to OpenRouter providers, and `CHROMA_TOKEN` applies to the ChromaDB server at `CHROMA_URL` (or a loopback one).

### Credential sources

Each provider's API key, and the ChromaDB token, can come from three sources:

- **Vault key**: typed into the settings and saved in the plugin's `data.json`, unencrypted unless you turn on [encryption](#encrypting-vault-keys). It travels with the vault (sync, backups, git, copies), so the vault works on another device or for another user without re-entering keys, and so does anyone who gets a copy of the vault.
- **Obsidian secret**: a named entry in Obsidian's Keychain (Settings -> Keychain; Obsidian 1.11.4 or later). It is encrypted but stored per device and per vault, so it does not sync; every plugin in the vault can read it. The plugin stores only the entry's name. Entries whose names match the provider's host or name (for example `openai-key` for `api.openai.com`) are listed as suggestions; none is used until you choose it. Edits made in Obsidian's Keychain are picked up without a restart.
- **Environment**: the variables above.

The first source in the **Credential order** that has a value is used; the settings show which one is in use. The global order (Providers tab, default: vault key, Obsidian secret, environment) applies to every provider and to ChromaDB unless one chooses its own order. To keep keys out of a shared vault, leave vault keys empty or put the Obsidian secret first. Plaintext keys from earlier versions move into the Keychain entry those versions used the first time the plugin loads.

### Encrypting vault keys

Settings -> Encryption can encrypt vault keys with a password, so `data.json` holds only ciphertext (AES-256-GCM, with the key derived from the password by PBKDF2-SHA256, 600,000 iterations, salted with a random 16-byte salt and a unique vault identifier `vaultId`). Turning it on encrypts the vault keys already saved; turning it off saves them unencrypted again. Keychain entries and environment variables are not affected.

When the plugin loads, encrypted vault keys are locked. They are unlocked, in this order, by:

1. **Remember on this device** (off by default): the derived key, kept in Obsidian's Keychain for this vault on this device. Like any Keychain entry, other plugins in the vault can read it.
2. **Password / key file**: a file containing either the exported vault-bound encryption key (`llms-key-v1:<vaultId>:<base64>`, written with **Write key file** while unlocked) or the plain password. If the file is missing, invalid, or belongs to a different vault, it is ignored and the password prompt is shown. It can be inside the vault's config folder (for example `.obsidian/llms-for-vaults.key`), which places the encryption key alongside the ciphertext (`data.json`) so anyone with a copy of the vault can decrypt the keys (git and file sync copy both; Obsidian Sync may skip arbitrary config files). On desktop it can instead be an absolute path outside the vault, available only on that device. Files elsewhere in the vault are refused because search, indexing and chat tools can read them. **Create** writes a file with a random password if you prefer not to choose one first.
3. **The password**, asked for once the workspace has loaded. Because the key file holds the same derived key (or password), typing the password unlocks the vault whenever the key file is missing or fails.

While locked, including after dismissing the password prompt, each credential uses the next source in its order. Run **Unlock encrypted vault keys** (or **Lock encrypted vault keys**) from the command palette at any time. There is no recovery if the password and password file are lost; enter the keys again after turning encryption off and on. Keys saved unencrypted before may remain in sync or git history, so rotate them with their providers if that matters.

The plugin requires Obsidian 1.11.4 or later, and the MCP client also needs an installer whose Electron bundles Node.js 22.15 or newer (the 1.11.4 installer ships Node 22.21). The installer is updated separately from the app: if connecting to an MCP server reports that a newer Obsidian installer is needed, download the latest installer from obsidian.md.

1. Install and start [Ollama](https://ollama.com/) and pull a chat model and an embedding model, for example `ollama pull llama3.2` and `ollama pull nomic-embed-text`.
2. Install **LLMs for Vaults** from Obsidian's Community plugins browser, or run `npm ci && npm run build` (or download a release zip) and copy `manifest.json`, `main.js` and `styles.css` into `<vault>/.obsidian/plugins/llms-for-vaults/`, then enable **LLMs for Vaults** in Community plugins settings.
3. The default **Built-in** vector store needs no setup. It keeps an exact cosine index in `vectors.json` in the plugin folder. Choose another store under Settings -> Storage if needed.
4. Verify model names, endpoints and the collection name. Run **Index vault for retrieval** from the command palette. Switching stores does not migrate data; index again.
5. Open **LLM Chat** from the ribbon or command palette. Use **Generate wiki page from active note** to create a wiki page next to the active note.

Defaults connect to Ollama at `http://127.0.0.1:11434` and ChromaDB at `http://127.0.0.1:8000`. Both services must be reachable from the device running Obsidian. Existing chat and embedding settings are migrated to provider entries.

Under **Providers**, add connections with an API type, base URL, optional bearer token, and model IDs (one per line) for chat and/or embeddings. OpenAI-compatible URLs include `/v1`; for OpenRouter use `https://openrouter.ai/api/v1`. Each connection can reuse its key across multiple models. Select the active models independently in **Chat** and **Embeddings**; per-chat model selection is not yet available. Select another model before removing an active model or provider. Changing embedding models or endpoints requires a separate collection and reindex. Turn off **Vault embeddings** in chat to avoid retrieval.

Development environment variables initialize the legacy connection when provider entries are first created; once saved, edit the provider entry to change its key or endpoint.

## PDF and image extraction

To index and search PDFs and PNG/JPEG images, install `pdftotext` and `pdftoppm` from Poppler plus Tesseract with English language data, and enable **OCR → Include PDFs and images**. On Debian/Ubuntu the packages are `poppler-utils` and `tesseract-ocr`.

By default, the plugin finds each executable on Obsidian's `PATH`. If Obsidian cannot find one, set its individual absolute executable path under **OCR** (for example `/opt/homebrew/bin/tesseract` on macOS, `/usr/bin/pdftotext` on Linux, or `C:\Program Files\Tesseract-OCR\tesseract.exe` on Windows). Enter paths without quotes or arguments; spaces are supported. Windows batch files are not supported. Leave a field blank to use `PATH`. **Test OCR executables** runs their version commands and reports failures; it does not test language data or OCR accuracy. Only configure trusted executables.

Extraction runs locally; indexing sends extracted text to the configured embedding service. Files and extraction output are limited to 64 MiB, and each utility has a two-minute timeout. Reindex after changing the opt-in or executable paths to update existing indexed text; disabling the opt-in prevents binary retrieval immediately and removes old binary chunks on the next index.

## ChromaDB with Docker Compose

With Docker and Docker Compose installed, run:

```bash
docker compose up -d chromadb
```

This starts ChromaDB 1.3.5 on `127.0.0.1:8000`. Check it with:

```bash
curl http://127.0.0.1:8000/api/v2/heartbeat
```

In Obsidian on the same host, select **ChromaDB server** under Settings -> Storage and use the default URL, tenant and database. Index the vault after switching stores.

The server stores data in the `chroma-data` Docker volume:

- `docker compose down` stops it without deleting data.
- `docker compose down -v` stops it and deletes the volume and index.

The endpoint is unauthenticated and bound to host loopback. For Obsidian inside the devcontainer, use the devcontainer configuration described in [Development](development.md).

For a ChromaDB server that requires authentication, set its bearer token under Settings -> Storage -> **ChromaDB token**, from any of the [credential sources](#credential-sources). It is sent only over HTTPS or to a loopback host; the plugin refuses to send it over plain HTTP to any other host. Plain HTTP to a non-loopback ChromaDB server (with or without a token) sends note text unencrypted, so the storage tab warns about it.

## Request timeouts and cancelling

Chat, embedding and model-list requests are cancelled after **Request timeout (seconds)** (Settings -> Chat; default 600, `0` disables). For streamed chat the limit applies to silence between chunks, not to the total time. The **Stop** button next to Send cancels the running chat turn and any approval prompt it is waiting for; the message stays in the queue as failed and can be retried. Disabling the plugin cancels in-flight work as well.

Use **Test connection** in the Chat or Embeddings tab before indexing. Chat sends a short prompt with a 16-token reply cap; embeddings test document and query requests and report vector dimensions.
