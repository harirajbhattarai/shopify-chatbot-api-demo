# Shopify Chatbot Demo

A local storefront chat widget and Express API. The API uses OpenAI embeddings to find relevant support documents in Supabase and answers questions from those documents.

## Run locally

1. Use Node.js 22 or later and run `npm ci`.
2. Run `cp .env.example .env`. Set the Supabase project URL, server-side Supabase key, and OpenAI API key for your own sandbox. Keep `.env` local.
3. Configure the database described below and add fictional store policies to `documents`. Run `node scripts/embed-documents.mjs` to embed any documents without an embedding.
4. Run `node server.mjs` and open [the chat widget](http://127.0.0.1:3001/demo). Try asking about one of the policies you added. `GET /` returns the API health status.

The first chat request creates a signed session. Subsequent chat messages and history requests use the session ID and token. Set `SESSION_SIGNING_SECRET` to a generated random value if you want sessions to survive a local restart.

## Database contract

- `documents` stores `id`, `title`, `content`, `source_type`, `source_id`, and a pgvector `embedding`. Use 1536 dimensions for the default embedding model.
- `match_documents(query_embedding, match_count)` returns `title`, `content`, `source_type`, `source_id`, and cosine `similarity`, ordered from the closest match.
- `chat_logs` stores `id`, `session_id`, `user_message`, `assistant_message`, `matched_sources` (JSON), `confidence`, `escalated`, `sender`, and `created_at`.

Enable row-level security on both tables and grant only the server role access to the tables and matching function. The browser widget talks to the local Express API. Use a sandbox Supabase project and fictional data for this demo.
