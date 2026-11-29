CREATE TYPE "public"."call_status" AS ENUM('initiated', 'bridged', 'answered', 'missed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."sms_direction" AS ENUM('inbound', 'outbound');--> statement-breakpoint
CREATE TYPE "public"."template_variant" AS ENUM('A', 'B', 'system');--> statement-breakpoint
CREATE TABLE "call_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"tracking_number_id" uuid NOT NULL,
	"call_control_id" text NOT NULL,
	"call_leg_id" text,
	"caller_number" text NOT NULL,
	"source_channel" text NOT NULL,
	"status" "call_status" DEFAULT 'initiated' NOT NULL,
	"hangup_cause" text,
	"ring_duration_sec" integer,
	"duration_sec" integer,
	"occurred_at" timestamp with time zone NOT NULL,
	"call_session_id" text,
	"forward_call_control_id" text,
	"bridged_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"last_event_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "call_logs_call_control_id_unique" UNIQUE("call_control_id"),
	CONSTRAINT "call_logs_caller_e164_ck" CHECK ("call_logs"."caller_number" ~ '^\+[1-9][0-9]{6,14}$' or "call_logs"."caller_number" = 'anonymous')
);
--> statement-breakpoint
CREATE TABLE "opt_outs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"phone_number" text NOT NULL,
	"opted_out_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_keyword" text NOT NULL,
	CONSTRAINT "opt_outs_tenant_phone_uq" UNIQUE("tenant_id","phone_number"),
	CONSTRAINT "opt_outs_e164_ck" CHECK ("opt_outs"."phone_number" ~ '^\+[1-9][0-9]{6,14}$')
);
--> statement-breakpoint
CREATE TABLE "optimization_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"metrics_json" jsonb NOT NULL,
	"recommendations_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "optimization_reports_tenant_period_uq" UNIQUE("tenant_id","period_start")
);
--> statement-breakpoint
CREATE TABLE "processed_webhooks" (
	"event_id" text PRIMARY KEY NOT NULL,
	"event_type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sms_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"telnyx_message_id" text,
	"direction" "sms_direction" NOT NULL,
	"caller_number" text NOT NULL,
	"tracking_number" text NOT NULL,
	"template_variant" "template_variant",
	"body" text NOT NULL,
	"media_urls" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"delivery_status" text NOT NULL,
	"call_log_id" uuid,
	"keyword" text,
	"attributed_variant" "template_variant",
	"attributed_sms_id" uuid,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sms_events_telnyx_message_id_unique" UNIQUE("telnyx_message_id"),
	CONSTRAINT "sms_events_call_log_id_unique" UNIQUE("call_log_id"),
	CONSTRAINT "sms_events_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"forwarding_number" text NOT NULL,
	"ring_timeout_sec" integer DEFAULT 20 NOT NULL,
	"sms_template_a" text NOT NULL,
	"sms_template_b" text,
	"active_ab_test" boolean DEFAULT false NOT NULL,
	"alert_webhook_url" text,
	"ten_dlc_campaign_id" text,
	"cooldown_minutes" integer DEFAULT 15 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"timezone" text DEFAULT 'America/Los_Angeles' NOT NULL,
	"help_message" text,
	"dashboard_token_hash" text,
	"ab_sequence" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_dashboard_token_hash_unique" UNIQUE("dashboard_token_hash"),
	CONSTRAINT "tenants_forwarding_e164_ck" CHECK ("tenants"."forwarding_number" ~ '^\+[1-9][0-9]{6,14}$'),
	CONSTRAINT "tenants_ring_timeout_ck" CHECK ("tenants"."ring_timeout_sec" between 5 and 60),
	CONSTRAINT "tenants_cooldown_ck" CHECK ("tenants"."cooldown_minutes" between 0 and 1440)
);
--> statement-breakpoint
CREATE TABLE "tracking_numbers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"e164_number" text NOT NULL,
	"channel_label" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tracking_numbers_e164_number_unique" UNIQUE("e164_number"),
	CONSTRAINT "tracking_numbers_e164_ck" CHECK ("tracking_numbers"."e164_number" ~ '^\+[1-9][0-9]{6,14}$')
);
--> statement-breakpoint
ALTER TABLE "call_logs" ADD CONSTRAINT "call_logs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_logs" ADD CONSTRAINT "call_logs_tracking_number_id_tracking_numbers_id_fk" FOREIGN KEY ("tracking_number_id") REFERENCES "public"."tracking_numbers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opt_outs" ADD CONSTRAINT "opt_outs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "optimization_reports" ADD CONSTRAINT "optimization_reports_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sms_events" ADD CONSTRAINT "sms_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sms_events" ADD CONSTRAINT "sms_events_call_log_id_call_logs_id_fk" FOREIGN KEY ("call_log_id") REFERENCES "public"."call_logs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_numbers" ADD CONSTRAINT "tracking_numbers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_logs_tenant_occurred_idx" ON "call_logs" USING btree ("tenant_id","occurred_at");--> statement-breakpoint
CREATE INDEX "call_logs_session_idx" ON "call_logs" USING btree ("call_session_id");--> statement-breakpoint
CREATE INDEX "call_logs_open_idx" ON "call_logs" USING btree ("status","occurred_at") WHERE ended_at is null;--> statement-breakpoint
CREATE INDEX "sms_events_tenant_caller_idx" ON "sms_events" USING btree ("tenant_id","caller_number","created_at");--> statement-breakpoint
CREATE INDEX "sms_events_tenant_created_idx" ON "sms_events" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "tracking_numbers_tenant_idx" ON "tracking_numbers" USING btree ("tenant_id");