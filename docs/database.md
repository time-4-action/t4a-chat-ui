# Database

PostgreSQL 18, with plain SQL through the [`postgres`](https://github.com/porsager/postgres) package. No ORM.

`postgres` is pinned to 4.4.0. Never go back to 3.4: after a lost connection it gave wrong rows back.
`tests/large.test.ts` and `tests/outage.test.ts` show whether an upgrade is safe.

---

## Connection and migrations

`lib/db.ts` holds one pool per process (10 connections, UTC) from `DATABASE_URL`. When Postgres does not answer, a
request fails in seconds: 5 s for a new connection, 10 s for a statement, and a connection that stays silent for 15 s
is dropped. Migrations and the copy script get 10 minutes.

The schema is the `MIGRATIONS` list in the same file. `instrumentation.ts` applies what is missing when the
server starts, in one transaction and under an advisory lock, so two processes may start together. A failed
migration stops the server. To change the schema, append an entry; never edit one that has shipped.

---

## Tables

| Table | Queries in | Purpose |
|-------|------------|---------|
| `conversations` | `models/conversation.ts` | Chat history per user |
| `user_usage` | `models/user-usage.ts` | Token usage and cost per user and model |
| `user_limits` | `models/user-limit.ts` | Spending limit per user |
| `user_preferences` | `models/user-preference.ts` | Communication preferences |
| `user_memories` | `models/user-memory.ts` | Persistent AI memory |
| `user_tones` | `models/user-tone.ts` | Custom writing tone profiles |
| `user_gmail` | `models/user-gmail.ts` | Encrypted Gmail tokens |
| `counted_steps` | `models/user-usage.ts` | Ids of model steps already counted, kept for a day (cleaned every hour) |
| `data_move` | `lib/db.ts` | The last copy from MongoDB, when the app first started here, and when it last ran |

`user_id` is always the Auth0 user `sub`. Ids are 24 hex characters: those from MongoDB were kept, and new
ones (`newId()`) look the same.

**t4a-admin reads `conversations`, `user_usage` and `user_limits` directly, and writes `user_limits`.**
Changing these three means changing t4a-admin too; `tests/data.test.ts` fails when their columns change.

### conversations

| Column | Type | Notes |
|--------|------|-------|
| `id` | text | Primary key, the id in `/chat/<id>` |
| `user_id` | text | Indexed with `updated_at desc` for the sidebar |
| `title` | text | "New Chat", then the first 60 characters of the first message |
| `messages` | jsonb | See below |
| `model` | text | Last used model id |
| `total_cost_usd` | double precision | Accumulated cost |
| `created_at`, `updated_at` | timestamptz | |

Each message: `_id`, `role` (`user` or `assistant`), `content` (the text), `files` (`mediaType`, `filename`,
`url`: a data URL for images, empty for others), `parts` (the full UI message, with tool results) and
`createdAt`. Messages from before `parts` existed lack it. jsonb does not keep the order of object keys.

### user_usage

Primary key (`user_id`, `model_id`). `conversation_count` (int), `input_tokens`, `output_tokens`,
`cache_read_tokens`, `cache_creation_tokens` (bigint) and `total_cost_usd` only ever grow; deleting a
conversation does not lower them.

### user_limits

| Column | Type | Notes |
|--------|------|-------|
| `user_id` | text | Primary key |
| `limit_usd` | double precision | The cap, set in t4a-admin |
| `period` | text | `daily`, `weekly` (from Sunday), `monthly` or `total` |
| `current_spend_usd` | double precision | Spent in the current window |
| `period_start` | timestamptz | Start of the current window |
| `updated_at` | timestamptz | |

Before each message `checkLimit()` starts a new window when the period has passed, then refuses the message
when the spend has reached the cap. After each step of the reply `recordUsage()` adds its cost to `user_usage`
and `user_limits` in one statement.

### user_preferences, user_memories, user_tones, user_gmail

See the migration in `lib/db.ts`. One row per user, except `user_tones` (many, at most one with `is_active`).
`personal_info` and `communication_style` are jsonb with fixed fields. `user_gmail` holds the refresh token
AES-256-GCM encrypted by `lib/gmail-crypto.ts`, with its `iv` and `auth_tag`; never log these.

---

## Rules for queries

- Every query on a user's data has `user_id = <session.user.sub>` in it. The id comes from the server-side
  session, never from the client. The one exception is `getConversationAsAdmin()`, for `admin:all`.
- Values go in as query parameters, never into the SQL text.
- Counters are added to in the database (`x = x + $1`) and messages appended with `||`, in one statement, so
  replies that finish at the same time are all counted.
- A reply is paid for, so the chat route saves it with `retryWrite()`: about 30 seconds of new attempts while
  Postgres does not answer, then one line in the log. The connection can also break after the write was stored,
  so such a write carries an id and does nothing the second time.
- Prefer one statement (with `WITH`) to `begin()` for such a write: it is stored whole or not at all.
- The server decides the type of a parameter. Cast one that the query doesn't type, such as
  `${date}::timestamptz` in a select list, and use only `timestamptz` columns.
- Text from users, models and tools goes through `text()`, `cleanText()` or `cleanJson()`: Postgres refuses
  the NUL character, and jsonb also refuses half of an emoji.

---

## Tests

`npm test` runs against real databases. Start them once:

```bash
docker run -d --name t4a-chat-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55461:5432 postgres:18-alpine
docker run -d --name t4a-chat-test-mongo -p 127.0.0.1:57461:27017 mongo:4.4   # only for tests/copy.test.ts
```

Other servers: `TEST_DATABASE_URL` and `TEST_MONGODB_URL`. Every test file creates its own database and drops it.
Models, Google and Auth0 are fakes, and any other network call fails the test.
