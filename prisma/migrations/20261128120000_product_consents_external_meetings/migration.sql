CREATE TABLE "auth_consents" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "document_version" TEXT NOT NULL,
  "personal_data" BOOLEAN NOT NULL,
  "offer" BOOLEAN NOT NULL,
  "marketing" BOOLEAN NOT NULL,
  "source" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "auth_consents_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "auth_consents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "auth_consents_user_id_created_at_idx" ON "auth_consents"("user_id", "created_at");
ALTER TABLE "meetings" ADD COLUMN "external_client" BOOLEAN NOT NULL DEFAULT false;

-- Append the agreed six-month terms without rewriting paid rewards or their historical terms.
INSERT INTO "partner_terms" ("id", "commission_bps", "eligible_months", "hold_days", "minimum_payout_kopecks", "payout_frequency", "payout_anchor_date", "effective_at", "actor_id")
SELECT 'partner_terms_six_months_20261128', t.commission_bps, 6, t.hold_days, t.minimum_payout_kopecks,
       t.payout_frequency, t.payout_anchor_date, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), 'migration:20261128'
FROM (SELECT * FROM "partner_terms" WHERE effective_at <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') ORDER BY effective_at DESC, id DESC LIMIT 1) t
WHERE t.eligible_months <> 6;
