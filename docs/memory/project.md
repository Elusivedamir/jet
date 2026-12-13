# Проект Jetson Messenger

## Целевая аудитория
Пользователи из России.

## Платёжный провайдер
YooKassa (ЮKassa). Stripe **не используется**.

## Node.js
Версия: **20.x** (проверьте `node -v` в рабочем окружении).

## Скрипты
```bash
# Компиляция TypeScript
build: tsc -p tsconfig.json && cp schema.sql dist/schema.sql
# Тесты
test: npm run build && node --test --test-concurrency=1 dist/test/*.test.js
# Запуск
start: node dist/src/server.js
```

## Ключевые зависимости
```json
{
  "pg": "8.13.1",
  "typescript": "5.7.2",
  "@types/node": "22.10.2",
  "@types/pg": "8.11.10"
}
```

## Переменные окружения
- `DATABASE_URL` – URL PostgreSQL
- `PORT` – порт для HTTP
- `SSE_MAX_CONNECTIONS` – лимит SSE‑соединений
- другие переменные описаны в `server.ts` (см. код).