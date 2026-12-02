CREATE TYPE "SupportStatus" AS ENUM ('OPEN', 'WAITING_USER', 'CLOSED');
CREATE TYPE "SupportCategory" AS ENUM ('GENERAL', 'BILLING', 'MEETINGS', 'TECHNICAL');
CREATE TABLE "support_tickets" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "number" SERIAL NOT NULL UNIQUE,
  "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "subject" VARCHAR(160) NOT NULL,
  "category" "SupportCategory" NOT NULL,
  "status" "SupportStatus" NOT NULL DEFAULT 'OPEN',
  "request_id" TEXT NOT NULL,
  "user_unread" BOOLEAN NOT NULL DEFAULT false,
  "admin_unread" BOOLEAN NOT NULL DEFAULT true,
  "last_message_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updated_at" TIMESTAMP(3) NOT NULL,
  UNIQUE ("user_id", "request_id")
);
CREATE INDEX "support_tickets_user_id_updated_at_id_idx" ON "support_tickets"("user_id", "updated_at", "id");
CREATE INDEX "support_tickets_status_updated_at_id_idx" ON "support_tickets"("status", "updated_at", "id");
CREATE TABLE "support_messages" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "ticket_id" TEXT NOT NULL REFERENCES "support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "author_key" TEXT NOT NULL,
  "from_support" BOOLEAN NOT NULL,
  "body" TEXT NOT NULL,
  "request_id" TEXT NOT NULL,
  "email_status" "NotificationEmailStatus" NOT NULL DEFAULT 'SKIPPED',
  "email_sent_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  UNIQUE ("ticket_id", "author_key", "request_id")
);
CREATE INDEX "support_messages_ticket_id_created_at_id_idx" ON "support_messages"("ticket_id", "created_at", "id");
CREATE INDEX "support_messages_email_status_id_idx" ON "support_messages"("email_status", "id");
