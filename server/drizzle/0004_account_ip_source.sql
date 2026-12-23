ALTER TABLE "accounts" ADD COLUMN "ip_source" "cidr" GENERATED ALWAYS AS (CASE
        WHEN ip_first_seen IS NULL THEN '0.0.0.0/32'::cidr
        WHEN family(ip_first_seen) = 6 AND NOT ip_first_seen <<= '::ffff:0:0/96'::inet
          THEN network(set_masklen(ip_first_seen, 48))
        ELSE network(set_masklen(ip_first_seen, CASE family(ip_first_seen) WHEN 6 THEN 128 ELSE 32 END))
      END) STORED NOT NULL;--> statement-breakpoint
CREATE INDEX "accounts_ip_source_idx" ON "accounts" USING btree ("ip_source");