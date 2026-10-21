# JobPilot

JobPilot is a local-first job search assistant. The current milestone provides a multi-conversation chat workspace plus a Markdown resume fact layer shared by the Web UI and CLI, with per-conversation context and persistent message history.

## Local development

Prerequisites: Python 3.12+, Node.js 20+, npm, and Docker Compose.

1. Copy `.env.example` to `.env` and set `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` for your OpenAI-compatible endpoint. Keep `.env` private.
2. Start the local database:

   ```powershell
   docker compose up -d postgres
   ```

3. Install and migrate the API:

   ```powershell
   cd backend
   python -m venv ..\.venv
   ..\.venv\Scripts\python -m pip install -r requirements.lock
   ..\.venv\Scripts\python -m pip install -e . --no-deps
   ..\.venv\Scripts\alembic upgrade head
   ..\.venv\Scripts\uvicorn app.main:app --reload --host 127.0.0.1 --port 8002
   ```

4. In a second terminal, start the Web UI:

   ```powershell
   cd frontend
   npm install
   npm run dev -- --host 127.0.0.1
   ```

5. Open `http://127.0.0.1:5173`.

The API listens on `127.0.0.1` only. Do not expose this unauthenticated first milestone to the public internet. The browser stores no model API key; all model requests are made by the API.

## CLI

After installing the backend package, run this from the repository root:

```powershell
.\.venv\Scripts\jobpilot.exe
```

Set `JOBPILOT_API_URL` only if the local API uses a different address. CLI and Web conversations use the same API and PostgreSQL database.

## Tests

```powershell
cd backend
..\.venv\Scripts\python -m pytest
```

The chat tests use an in-memory fake model provider and do not call the configured model endpoint.

## M2 resume workflow

Open the `简历事实` control in the Web workspace to:

- paste Markdown or select a `.md` file;
- review and edit the structured draft;
- confirm a version before it becomes usable fact;
- save job preferences separately from resume facts;
- add knowledge items and confirm them individually.

Resume Markdown is sent to the configured model Base URL for structured extraction. When the model is unavailable, the API uses a deterministic Markdown-heading fallback and keeps the version pending confirmation. Use a redacted sample for local checks until you have confirmed the model endpoint and privacy boundary.

## Existing standalone model check

`llm_client.py` remains available for direct endpoint diagnostics:

```powershell
python .\llm_client.py --check
python .\llm_client.py --message "用一句话介绍你自己"
```

## Compatibility boundary

The standalone client covers model listing and non-streaming text chat using `/models` and `/chat/completions`. The JobPilot API adds streaming chat for the selected OpenAI-compatible endpoint. Image input, tool calls, JSON mode, and reasoning controls remain future capabilities.
