-- Existing fork databases recorded 0193_happy_betty_ross (when=1790029509178)
-- after upstream's 0192..0196 timestamps, so Drizzle skips 0192..0196 when
-- upgrading from the fork. Reapply 0192..0194 and 0196 idempotently (0195's
-- whitelabelingConfig default is superseded by 0199, which runs at
-- when=1794810811847) and retain the fork-only application columns.
ALTER TYPE "public"."DnsProviderType" ADD VALUE IF NOT EXISTS 'ovh';--> statement-breakpoint
ALTER TYPE "public"."VaultProviderType" ADD VALUE IF NOT EXISTS 'aws-parameter-store' BEFORE 'doppler';--> statement-breakpoint
ALTER TABLE "sso_provider" ADD COLUMN IF NOT EXISTS "domain_verified" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "compose" ADD COLUMN IF NOT EXISTS "pullImages" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "swarmVipConnectionReuse" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "ingressServerIds" text[] DEFAULT ARRAY[]::text[] NOT NULL;
