"""Store channel conversations and durable web requests in PostgreSQL."""
from alembic import op

revision = "0007_chat_storage"
down_revision = "0006_wechat_state"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE SEQUENCE chat_entry_seq AS integer;
        CREATE TABLE handled (key text PRIMARY KEY);
        CREATE TABLE conversation_turns (
            turn integer PRIMARY KEY DEFAULT nextval('chat_entry_seq'),
            window_key text NOT NULL, question text NOT NULL, reply text NOT NULL,
            web_request_id text
        );
        CREATE INDEX conversation_recent ON conversation_turns(window_key, turn);
        CREATE UNIQUE INDEX web_turn_request ON conversation_turns(window_key, web_request_id) WHERE web_request_id IS NOT NULL;
        CREATE TABLE preferences (
            window_key text NOT NULL, member text NOT NULL, topic text NOT NULL,
            value text NOT NULL, source text NOT NULL, PRIMARY KEY(window_key, member, topic)
        );
        CREATE TABLE preference_turns (
            turn integer REFERENCES conversation_turns ON DELETE CASCADE,
            member text NOT NULL, topic text NOT NULL, PRIMARY KEY(turn, member, topic)
        );
        CREATE TABLE web_threads (
            account_id text NOT NULL, id text NOT NULL, updated_at text,
            pinned boolean NOT NULL DEFAULT false, title text,
            PRIMARY KEY(account_id, id)
        );
        CREATE TABLE web_requests (
            account_id text NOT NULL, id text NOT NULL, thread_id text NOT NULL,
            question text NOT NULL, mode text, status text NOT NULL,
            created_at text NOT NULL, updated_at text NOT NULL, display_reply text, error text,
            attempt integer NOT NULL DEFAULT 1, seq integer NOT NULL DEFAULT nextval('chat_entry_seq'),
            PRIMARY KEY(account_id, id), FOREIGN KEY(account_id, thread_id) REFERENCES web_threads(account_id,id) ON DELETE CASCADE,
            CHECK(status IN ('running','completed','failed','cancelled','interrupted'))
        );
        CREATE UNIQUE INDEX web_request_running ON web_requests(account_id, thread_id) WHERE status='running';
        CREATE INDEX web_requests_thread ON web_requests(account_id, thread_id, seq);
        CREATE TABLE web_request_deleted (account_id text NOT NULL, id text NOT NULL, PRIMARY KEY(account_id,id));
        CREATE TABLE private_reminders (
            code text PRIMARY KEY, slot text NOT NULL, platform text NOT NULL, account text NOT NULL,
            chat text NOT NULL, text text NOT NULL, due bigint NOT NULL,
            state text NOT NULL DEFAULT 'pending', version integer NOT NULL DEFAULT 1
        );
        CREATE INDEX private_reminder_due ON private_reminders(state,due);
        CREATE INDEX private_reminder_owner ON private_reminders(slot,platform,account,chat,due);
        CREATE TABLE reminder_follow_up (
            window_key text NOT NULL, slot text NOT NULL, context text NOT NULL, PRIMARY KEY(window_key,slot)
        );
    """)


def downgrade():
    for table in (
        "reminder_follow_up", "private_reminders", "web_request_deleted", "web_requests",
        "web_threads", "preference_turns", "preferences", "conversation_turns", "handled",
    ):
        op.drop_table(table)
    op.execute("DROP SEQUENCE chat_entry_seq")
