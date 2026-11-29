.PHONY: help setup up down logs ps seed-demo simulate test check test-db-down build clean

help: ## list targets
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

setup: ## install deps + create .env with dev keys/tokens
	npm ci
	npm run keys:dev

up: ## build and start app, postgres, prometheus, grafana
	docker compose up -d --build --wait

down: ## stop the stack (data volumes kept)
	docker compose down

logs: ## follow app logs
	docker compose logs -f app

ps: ## service health
	docker compose ps

seed-demo: ## create the demo tenant and print its dashboard token
	npm run seed -- --demo

simulate: ## fire signed webhooks at the running stack and verify DB + /metrics
	npm run simulate

check: ## typecheck + lint + tests (CI gate)
	npm run typecheck
	npm run lint
	npm test

test: ## run the test suite (boots an ephemeral Postgres on :5434)
	npm test

test-db-down: ## stop the test Postgres
	docker compose -f docker-compose.test.yml down

build: ## compile TypeScript to dist/
	npm run build

clean: ## remove the stack AND its volumes (destroys local data)
	docker compose down -v
